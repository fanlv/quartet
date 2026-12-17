package job

import (
	"context"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/pkg/strutil"
	"github.com/fanlv/quartet/backend/services/usagestats"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/model"
)

// executeAIProviderTurn runs one AI Provider round and returns its accumulated assistant
// text and error for the caller to finalize the job.
func (s *serviceImpl) executeAIProviderTurn(ctx context.Context, job *model.Job, runner JobRunner, msg string, sessionID string, opts *SendMessageOptions) (string, error) {
	logger.Debugf(ctx, "[step] run: jobId=%s msg=%s", job.ID, strutil.TruncateRunesWithEllipsis(msg, 200))

	clientMessageID := ""
	if opts != nil {
		clientMessageID = opts.ClientMessageID
	}
	messages := opts.getMessages()
	if messages == nil {
		messages = []*chatmessage.Message{chatmessage.UserMessage(msg)}
	}
	handler := newAIProviderEventHandler(ctx, job.ID, sessionID, clientMessageID, messages, s)
	// An interactive send treats RUN_STARTED as the run's semantic boundary
	// used by the UI for per-round duration. It MUST share the same clock read
	// as the persisted job.StartedAt to keep live vs reload consistent.
	s.mu.RLock()
	runStartedAt := job.StartedAt
	s.mu.RUnlock()
	if runStartedAt <= 0 {
		runStartedAt = s.nowMillis()
	}
	handler.roundStartedAt = runStartedAt
	started := &model.RunStartedEvent{
		BaseEvent: model.BaseEvent{
			Type: model.EventTypeRunStarted, JobID: job.ID,
			SessionID: sessionID, RunID: handler.runID,
			Timestamp: runStartedAt,
		},
		ClientMessageID: clientMessageID,
	}
	if opts != nil && opts.FromMessageQueue && opts.AIProviderBinding != nil {
		started.AIProviderID = opts.AIProviderBinding.AIProviderID
		started.ModelID = resolveUsageSessionModelID(runner, sessionID)
		started.ACPThoughtLevel = opts.ACPThoughtLevel
	}
	s.Publish(job.ID, started)

	// CONTRACT: RunIteration must not return until messages.jsonl has been
	// flushed for this round. The §2.4 "先写 messages.jsonl，再发轮次结束
	// 事件" invariant — and therefore A-class GC safety — depends on this:
	// publishRunOutcome below fires the round-end event that lets the
	// buffer reclaim the round's chunks. If a future AI Provider framework moves
	// jsonl write to an async path, A-class GC could reclaim chunks before
	// they appear in messages.jsonl, leaving reconnecting clients blind.
	start := time.Now()
	err := runner.RunIteration(ctx, sessionID, messages, handler)
	duration := time.Since(start)

	if usage := handler.roundUsage; usage != nil {
		s.Publish(job.ID, &model.CustomEvent{
			BaseEvent: model.BaseEvent{
				Type: model.EventTypeCustom, JobID: job.ID,
				SessionID: sessionID, RunID: handler.runID, Timestamp: usage.FinishedAt,
			},
			Name:  model.CustomNameRoundUsage,
			Value: map[string]any{"roundUsage": usage},
		})
	}

	logger.Debugf(ctx, "[step] iter done: jobId=%s session=%s durMs=%d", job.ID, sessionID, duration.Milliseconds())
	// Resolve usage attribution from the session after the run: the session is
	// the source of truth for the model that actually executed.
	stepModelID := resolveUsageSessionModelID(runner, sessionID)
	fin := aiProviderTurnFinalization{
		ctx:          ctx,
		job:          job,
		sessionID:    sessionID,
		handler:      handler,
		start:        start,
		duration:     duration,
		err:          err,
		stepModelID:  stepModelID,
		aiProviderID: usagestats.SessionAIProviderID(runner, sessionID),
	}
	if isInterruptedRun(err) {
		s.finalizeInterruptedAIProviderTurn(fin)
	} else {
		s.finalizeAIProviderTurn(fin)
	}
	return handler.AccumulatedContent(), err
}

type aiProviderTurnFinalization struct {
	ctx          context.Context
	job          *model.Job
	sessionID    string
	handler      *aiProviderEventHandler
	start        time.Time
	duration     time.Duration
	err          error
	stepModelID  string
	aiProviderID string
}

func (s *serviceImpl) finalizeInterruptedAIProviderTurn(fin aiProviderTurnFinalization) {
	// err distinguishes user Stop (context.Canceled) from job-level
	// deadline (context.DeadlineExceeded) — both fall under "interrupted"
	// but the operator cause is different and the bare log without err
	// can't tell them apart.
	logger.Debugf(fin.ctx, "[step] iter interrupted: jobId=%s session=%s durMs=%d err=%v", fin.job.ID, fin.sessionID, fin.duration.Milliseconds(), fin.err)
	// Stop / cancel still consumed wall-clock and tokens — record what
	// the accumulator captured so usage stats reflect reality (spec
	// 01-data-model: "Completed / Failed / Stopped 都计入").
	interruptedAt := fin.start.Add(fin.duration).UnixMilli()
	s.recordUsageSnapshot(fin.job, fin.handler, fin.aiProviderID, fin.stepModelID, interruptedAt, fin.duration.Milliseconds())
	// Close the buffer round even on cancel: RUN_STARTED was already
	// published, so the buffer's openRoundID points at this round. Without
	// the closing event, ResumeGC on the next SendMessage cannot reclaim the
	// round's A-class chunks (gc condition is round.closed && cursor >=
	// endSeq, which never holds when no end event arrives). Publish only —
	// do not record into Progress.Results (interactive runs never touch it).
	s.publishRunOutcome(fin.job.ID, fin.sessionID, fin.handler.runID, fin.err, interruptedAt)
}

func (s *serviceImpl) finalizeAIProviderTurn(fin aiProviderTurnFinalization) {
	runFinishedAt := s.nowMillis()
	s.mu.Lock()
	fin.job.FinishedAt = runFinishedAt
	s.mu.Unlock()

	s.publishRunOutcome(fin.job.ID, fin.sessionID, fin.handler.runID, fin.err, runFinishedAt)

	// Record per-turn usage stats; the run-finished timestamp doubles as the
	// finalize moment.
	s.recordUsageSnapshot(fin.job, fin.handler, fin.aiProviderID, fin.stepModelID, runFinishedAt, fin.duration.Milliseconds())
}

func resolveUsageSessionModelID(runner JobRunner, sessionID string) string {
	if runner == nil || sessionID == "" {
		return ""
	}
	return runner.SessionModelID(sessionID)
}
