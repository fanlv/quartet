package handler

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/types/agui"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/msgextra"
)

// jobRunnerImpl implements job.JobRunner using Handler's internal methods.
// It handles interactive messages and Graph AI Provider node execution.
type jobRunnerImpl struct {
	h                        *Handler
	workdir                  string
	wsID                     string
	preparedExecutionOnce    sync.Once
	preparedExecutionRelease func()
	prepareAccepted          func(context.Context, string) error
}

// shellSessionType marks a display-only Shell node transcript session. It is a
// non-ai-provider marker: RunIteration never runs against it and it never matches a
// live ACP AI Provider selector on the frontend, so history still loads/renders
// through the standard session path.
const shellSessionType = "shell"

var _ job.JobRunner = (*jobRunnerImpl)(nil)

// newJobRunner creates a jobRunnerImpl from a job's current fields.
func newJobRunner(h *Handler, j *model.Job) *jobRunnerImpl {
	return &jobRunnerImpl{
		h:       h,
		workdir: j.Workdir,
		wsID:    j.WorkspaceID,
	}
}

func (r *jobRunnerImpl) holdPreparedExecution(release func()) {
	r.preparedExecutionRelease = release
}

func (r *jobRunnerImpl) ReleasePreparedExecution() {
	if r == nil || r.preparedExecutionRelease == nil {
		return
	}
	r.preparedExecutionOnce.Do(r.preparedExecutionRelease)
}

func (r *jobRunnerImpl) PrepareAcceptedMessage(ctx context.Context, jobID string) error {
	if r == nil || r.prepareAccepted == nil {
		return nil
	}
	return r.prepareAccepted(ctx, jobID)
}

func (r *jobRunnerImpl) InitSession(ctx context.Context, jobID string, overrides *model.SessionOverrides) (string, error) {
	var aiProviderType string
	var modelID string
	var acpMode string
	var acpThoughtLevel string
	var aiProviderBinding *model.AIProviderRuntimeBinding
	if overrides != nil {
		aiProviderType = overrides.AIProviderType
		aiProviderBinding = overrides.AIProviderBinding
		modelID = overrides.ModelID
		acpMode = overrides.ACPMode
		acpThoughtLevel = overrides.ACPThoughtLevel
	}

	s, err := r.h.createSessionWithBinding(ctx, modelID, aiProviderType, r.workdir, r.wsID, jobID, aiProviderBinding)
	if err != nil {
		r.ReleasePreparedExecution()
		return "", err
	}
	if acpMode != "" || acpThoughtLevel != "" {
		ss, err := r.h.getOrCreateSessionService(r.wsID, jobID)
		if err == nil {
			if acpMode != "" {
				if err := ss.UpdateACPMode(s.ID, acpMode); err != nil {
					logger.Errorf(ctx, "[InitSession] save session ACP mode failed: %v, sessionId=%s", err, s.ID)
				}
			}
			if acpThoughtLevel != "" {
				if err := ss.UpdateACPThoughtLevel(s.ID, acpThoughtLevel); err != nil {
					logger.Errorf(ctx, "[InitSession] save session ACP thought_level failed: %v, sessionId=%s", err, s.ID)
				}
			}
		}
	}
	return s.ID, nil
}

func (r *jobRunnerImpl) RunIteration(ctx context.Context, sessionID string, messages []*chatmessage.Message, handler agui.EventHandler) error {
	defer r.ReleasePreparedExecution()
	s, _, ok := r.h.getSessionByID(sessionID)
	if !ok {
		if reloaded, rok := r.h.reloadSessionByID(sessionID); rok {
			s = reloaded
			ok = true
		}
	}
	if !ok {
		return errSessionNotFound(sessionID)
	}

	// Try to update session title from the first user message content
	if len(messages) > 0 && messages[0].Role == chatmessage.User && messages[0].Content != "" {
		r.h.tryUpdateSessionTitleFromUserContent(ctx, s, messages[0].Content)
	}

	return r.h.runACPInternal(ctx, s, messages, handler)
}

// BeginShellSession mints a fresh session for a Graph Shell node and appends the
// executed script as the user message of a shell-output transcript, mirroring
// the AI Provider-node transcript shape so the Chat session sidebar renders it
// consistently. It is called when the node is
// enqueued (before the shell runs) so the session — and the script — surface
// immediately rather than only after a slow shell exits. The combined output is
// appended later by FinishShellSession. The session is for display only — it is
// never used as a §3 会话血缘 lineage parent. Returns the new session id.
func (r *jobRunnerImpl) BeginShellSession(ctx context.Context, jobID, script string, startedAt int64) (string, error) {
	// Shell sessions are plain transcripts with no live AI Provider behind them; type
	// them with a dedicated marker so history loads/renders through the standard
	// session path without matching any live ACP AI Provider selector on the frontend.
	s, err := r.h.createSession(ctx, "", shellSessionType, r.workdir, r.wsID, jobID)
	if err != nil {
		return "", err
	}
	userMsg := chatmessage.UserMessage(script)
	userMsg.Extra = map[string]any{
		msgextra.KeyShellOutput: true,
		msgextra.KeyStartedAt:   startedAt,
	}
	if err := r.h.transcriptStore.Append(ctx, r.wsID, jobID, s.ID, []*chatmessage.Message{userMsg}); err != nil {
		return "", fmt.Errorf("append shell script message: %w", err)
	}
	if ss, err := r.h.getOrCreateSessionService(r.wsID, jobID); err == nil {
		if err := ss.Touch(s.ID); err != nil {
			logger.Warnf(ctx, "[BeginShellSession] touch session failed: %v, sessionId=%s", err, s.ID)
		}
	}
	if err := r.h.jobService.AttachGraphSession(ctx, jobID, s.ID); err != nil {
		return "", fmt.Errorf("index shell transcript for job %s: %w", jobID, err)
	}
	return s.ID, nil
}

// FinishShellSession appends the combined stdout/stderr as the assistant message
// of a shell display session previously created by BeginShellSession, completing
// the transcript once the shell has exited.
func (r *jobRunnerImpl) FinishShellSession(ctx context.Context, jobID, sessionID, output string, startedAt, finishedAt int64) error {
	assistantMsg := chatmessage.AssistantMessage(output, nil)
	assistantMsg.Extra = map[string]any{
		msgextra.KeyShellOutput: true,
		msgextra.KeyStartedAt:   startedAt,
		msgextra.KeyFinishedAt:  finishedAt,
	}
	if err := r.h.transcriptStore.Append(ctx, r.wsID, jobID, sessionID, []*chatmessage.Message{assistantMsg}); err != nil {
		return fmt.Errorf("append shell output message: %w", err)
	}
	if ss, err := r.h.getOrCreateSessionService(r.wsID, jobID); err == nil {
		if err := ss.Touch(sessionID); err != nil {
			logger.Warnf(ctx, "[FinishShellSession] touch session failed: %v, sessionId=%s", err, sessionID)
		}
	}
	return nil
}

// RecordPromptUserMessage appends the rendered prompt of a Graph Prompt/评估
// node as the user message of its (already created) session, before the AI Provider
// runs. Mirrors BeginShellSession's persistence path so the Chat sidebar shows
// the auto-sent prompt the instant the node starts rather than only after the
// AI Provider subprocess warms up and starts replying. The message is tagged with
// KeyPrePersisted by the caller when forwarded to RunIteration so the AI Provider's
// BeginRun skips re-appending it (chatctx.BeginRun). Best-effort like the shell
// recorder: a failure is surfaced to the caller, which logs and falls back to
// the AI Provider's own in-Run persistence.
func (r *jobRunnerImpl) RecordPromptUserMessage(ctx context.Context, jobID, sessionID, content string, startedAt int64) error {
	userMsg := chatmessage.UserMessage(content)
	userMsg.Extra = map[string]any{
		msgextra.KeyStartedAt: startedAt,
	}
	if err := r.h.transcriptStore.Append(ctx, r.wsID, jobID, sessionID, []*chatmessage.Message{userMsg}); err != nil {
		return fmt.Errorf("append prompt user message: %w", err)
	}
	if ss, err := r.h.getOrCreateSessionService(r.wsID, jobID); err == nil {
		if err := ss.Touch(sessionID); err != nil {
			logger.Warnf(ctx, "[RecordPromptUserMessage] touch session failed: %v, sessionId=%s", err, sessionID)
		}
	}
	return nil
}

func errSessionNotFound(sessionID string) error {
	return &sessionNotFoundError{sessionID: sessionID}
}

// SessionLastAssistantMessage reads the latest assistant reply of a session for
// the Clarify node's「讨论结论」capture (§ 交互澄清结点). It scans the persisted
// transcript from the tail and returns the first non-empty assistant message.
// ok=false means the session has no assistant turn yet (a clarify node
// opened with no initial prompt that the user continued without a reply). The
// content is trimmed so a downstream {{...}} reference sees no leading/trailing
// whitespace.
func (r *jobRunnerImpl) SessionLastAssistantMessage(ctx context.Context, jobID, sessionID string) (string, bool, error) {
	if sessionID == "" {
		return "", false, nil
	}
	msgs, err := r.h.transcriptStore.Load(ctx, r.wsID, jobID, sessionID)
	if err != nil {
		return "", false, fmt.Errorf("load clarify session messages: %w", err)
	}
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if m == nil || m.Role != chatmessage.Assistant {
			continue
		}
		content := strings.TrimSpace(m.Content)
		if content == "" {
			continue
		}
		return content, true, nil
	}
	return "", false, nil
}

// SessionModelID resolves the usage-attribution model for sessionID, going
// through the shared session-service lookup so an evicted entry is reloaded
// from disk if the entry was evicted.
func (r *jobRunnerImpl) SessionModelID(sessionID string) string {
	if sessionID == "" {
		return ""
	}
	s, ok := r.h.lookupSession(sessionID)
	if !ok || s == nil {
		return ""
	}
	return strings.TrimSpace(s.ModelID)
}

func (r *jobRunnerImpl) SessionAIProviderID(sessionID string) string {
	if s, ok := r.h.lookupSession(sessionID); ok && s != nil {
		return s.AIProviderID
	}
	return ""
}

type sessionNotFoundError struct {
	sessionID string
}

func (e *sessionNotFoundError) Error() string {
	return "session not found: " + e.sessionID
}

// ResolveModelSnapshot returns a display name for modelID to freeze into a
// GraphRun snapshot. The ACP model identifier is already display-ready.
// An empty identifier degrades the snapshot without failing the run.
func (r *jobRunnerImpl) ResolveModelSnapshot(_ context.Context, modelID string) (string, bool) {
	if modelID == "" {
		return "", false
	}
	return modelID, true
}

func (r *jobRunnerImpl) ResolveAIProviderSnapshot(ctx context.Context, identifier string) (model.GraphAIProviderSnapshot, error) {
	snapshot, release, err := r.ResolveAIProviderSnapshotWithLease(ctx, identifier)
	if release != nil {
		release()
	}
	return snapshot, err
}

func (r *jobRunnerImpl) ResolveAIProviderSnapshotWithLease(
	ctx context.Context,
	identifier string,
) (model.GraphAIProviderSnapshot, func(), error) {
	resolved, found, err := r.h.aiProviderCatalog.Resolve(ctx, identifier)
	if err != nil {
		return model.GraphAIProviderSnapshot{}, nil, fmt.Errorf("resolve AI Provider %q failed: %w", identifier, err)
	}
	if !found {
		return model.GraphAIProviderSnapshot{}, nil, fmt.Errorf("resolve AI Provider %q failed: AI Provider does not exist", identifier)
	}
	if resolved.Deprecated || resolved.Lifecycle != model.AIProviderLifecycleActive {
		return model.GraphAIProviderSnapshot{}, nil, fmt.Errorf(
			"AIProviderID %q is not available for a new GraphRun: deprecated=%t lifecycle=%s",
			resolved.AIProviderID,
			resolved.Deprecated,
			resolved.Lifecycle,
		)
	}
	release, acquired := r.h.aiProviderExecutions.acquireExecution(resolved.AIProviderID)
	if !acquired {
		return model.GraphAIProviderSnapshot{}, nil, fmt.Errorf(
			"AIProviderID %q cannot be snapshotted for a new GraphRun: AI Provider deletion is in progress",
			resolved.AIProviderID,
		)
	}
	binding := model.AIProviderRuntimeBinding{
		AIProviderID: resolved.AIProviderID,
		Revision:     resolved.Revision,
		RuntimeKey:   resolved.RuntimeKey,
		Definition:   resolved.Definition,
	}
	if err := r.h.ensureBindingAvailable(ctx, binding); err != nil {
		release()
		return model.GraphAIProviderSnapshot{}, nil, err
	}
	return model.GraphAIProviderSnapshot{
		AIProviderID: resolved.AIProviderID,
		Revision:     resolved.Revision,
		RuntimeKey:   resolved.RuntimeKey,
		Definition:   resolved.Definition,
	}, release, nil
}

func (r *jobRunnerImpl) ValidateAIProviderBindingWithLease(
	ctx context.Context,
	binding model.AIProviderRuntimeBinding,
) (func(), error) {
	entry, found, err := r.h.aiProviderCatalog.Find(ctx, binding.AIProviderID)
	if err != nil {
		return nil, fmt.Errorf(
			"validate AIProviderID %q revision %q for Graph execution failed: %w",
			binding.AIProviderID,
			binding.Revision,
			err,
		)
	}
	if !found {
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot execute Graph: AI Provider does not exist",
			binding.AIProviderID,
			binding.Revision,
		)
	}
	if entry.Source == model.AIProviderCatalogSourceBuiltin &&
		entry.Builtin != nil && entry.Builtin.Deprecated {
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot execute Graph: AI Provider is deprecated",
			binding.AIProviderID,
			binding.Revision,
		)
	}
	if entry.Source == model.AIProviderCatalogSourceCustom &&
		(entry.Custom == nil || entry.Custom.Lifecycle != model.AIProviderLifecycleActive) {
		lifecycle := model.AIProviderLifecycle("")
		if entry.Custom != nil {
			lifecycle = entry.Custom.Lifecycle
		}
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot execute Graph: lifecycle=%q",
			binding.AIProviderID,
			binding.Revision,
			lifecycle,
		)
	}
	release, acquired := r.h.aiProviderExecutions.acquireExecution(binding.AIProviderID)
	if !acquired {
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot execute Graph: AI Provider deletion is in progress",
			binding.AIProviderID,
			binding.Revision,
		)
	}
	if err := r.h.ensureBindingAvailable(ctx, binding); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func (r *jobRunnerImpl) ValidateSessionAIProviderWithLease(
	ctx context.Context,
	sessionID string,
) (func(), error) {
	session, ok := r.h.lookupSession(sessionID)
	if !ok {
		return nil, fmt.Errorf("Graph session %q does not exist", sessionID)
	}
	var (
		binding model.AIProviderRuntimeBinding
		found   bool
		err     error
	)
	if session.AIProviderID != "" && session.AIProviderRevision != "" {
		binding, found, err = r.h.aiProviderCatalog.ResolveBinding(
			ctx,
			session.AIProviderID,
			session.AIProviderRevision,
		)
	} else {
		binding, found, err = r.h.aiProviderCatalog.ResolveLegacyBinding(ctx, session.Type)
	}
	if err != nil {
		return nil, fmt.Errorf("resolve Graph session %q AI Provider binding failed: %w", sessionID, err)
	}
	if !found {
		return nil, fmt.Errorf(
			"Graph session %q AI Provider reference %q does not exist",
			sessionID,
			firstNonEmptyString(session.AIProviderID, session.Type),
		)
	}
	return r.ValidateAIProviderBindingWithLease(ctx, binding)
}

func (r *jobRunnerImpl) ResolveLegacyAIProviderBinding(ctx context.Context, identifier string) (*model.AIProviderRuntimeBinding, error) {
	binding, found, err := r.h.aiProviderCatalog.ResolveLegacyBinding(ctx, identifier)
	if err != nil {
		return nil, fmt.Errorf("resolve legacy AI Provider %q failed: %w", identifier, err)
	}
	if !found {
		return nil, fmt.Errorf("resolve legacy AI Provider %q failed: AI Provider does not exist", identifier)
	}
	return &binding, nil
}
