package acp

import (
	"context"
	stdjson "encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	acpsdk "github.com/caelis-labs/acp-go-sdk"

	"github.com/fanlv/quartet/backend/pkg/json"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/model"
)

// IsBenignCloseErr reports whether err signals that the underlying ACP
// transport or JSON-RPC connection has already been closed. Best-effort
// notifications such as CancelSession on shutdown / run-switch routinely
// race the connection close (peer exit, idle reap, prior Conn.Close), and
// the resulting transport-closed / connection-closed return is part of the
// expected teardown — not a fault to alert on. Callers should downgrade
// the log level for these and keep WARN/ERROR for genuine RPC failures.
func IsBenignCloseErr(err error) bool {
	return errors.Is(err, acpsdk.ErrConnectionClosed) || errors.Is(err, acpsdk.ErrPeerClosed) ||
		errors.Is(err, os.ErrClosed) || errors.Is(err, io.ErrClosedPipe)
}

// IsSessionAlreadyLoaded reports whether err is an ACP AI Provider's rejection of a
// session/resume|load issued for a session that is still loaded in the live
// subprocess. Some AI Providers implement resume/load as a cold-restore-only
// operation (valid on a fresh connection / after a process restart) and answer
// with a JSON-RPC error whose payload says the session is "already loaded" when
// the target is still resident in memory. On a live connection that rejection
// is benign: it confirms the session is present and ready to prompt, so the
// caller can keep using the existing session id instead of treating it as a
// restore failure.
func IsSessionAlreadyLoaded(err error) bool {
	if err == nil {
		return false
	}
	const marker = "already loaded"
	var rpcErr *acpsdk.RequestError
	if errors.As(err, &rpcErr) {
		if strings.Contains(strings.ToLower(fmt.Sprint(rpcErr.Data)), marker) ||
			strings.Contains(strings.ToLower(rpcErr.Message), marker) {
			return true
		}
	}
	// The protocol error string is preserved through backend/pkg/acp's fmt.Errorf wrapping,
	// so match it even if the typed error was flattened somewhere upstream.
	return strings.Contains(strings.ToLower(err.Error()), marker)
}

// SessionID aliases the SDK session id so callers can store it without
// importing the SDK directly.
type SessionID = acpsdk.SessionId

// SessionResponse is the session state returned by ACP session methods.
type SessionResponse struct {
	SessionID     string                  `json:"sessionId"`
	ConfigOptions []sessionConfigOption   `json:"configOptions"`
	Modes         *model.SessionModeState `json:"modes"`
}

type sessionConfigOption struct {
	Type         string             `json:"type"`
	ID           string             `json:"id"`
	Category     string             `json:"category"`
	CurrentValue stdjson.RawMessage `json:"currentValue"`
	Options      stdjson.RawMessage `json:"options"`
}

// PromptStopReason is the terminal state returned by an ACP AI Provider for one
// prompt turn. Keep the SDK value behind this package boundary so service
// layers do not need to import the protocol SDK directly.
type PromptStopReason string

const (
	PromptStopReasonEndTurn         PromptStopReason = "end_turn"
	PromptStopReasonMaxTokens       PromptStopReason = "max_tokens"
	PromptStopReasonMaxTurnRequests PromptStopReason = "max_turn_requests"
	PromptStopReasonRefusal         PromptStopReason = "refusal"
	PromptStopReasonCancelled       PromptStopReason = "cancelled"
)

// PromptUsage holds the optional token counters returned with a prompt.
type PromptUsage struct {
	InputTokens       int64  `json:"inputTokens"`
	OutputTokens      int64  `json:"outputTokens"`
	TotalTokens       int64  `json:"totalTokens"`
	CachedReadTokens  *int64 `json:"cachedReadTokens,omitempty"`
	CachedWriteTokens *int64 `json:"cachedWriteTokens,omitempty"`
	ThoughtTokens     *int64 `json:"thoughtTokens,omitempty"`
}

// PromptResult is the terminal response for a prompt turn.
type PromptResult struct {
	StopReason    PromptStopReason `json:"stopReason"`
	Usage         *PromptUsage     `json:"usage,omitempty"`
	UserMessageID string           `json:"userMessageId,omitempty"`
}

// SessionConfigSelect is a stable view of a select option in ConfigOptions,
// avoiding SDK types leaking into higher service layers.
type SessionConfigSelect struct {
	// ConfigID is the ACP config option id (e.g. "reasoning_effort") used to
	// set this value through SetSessionConfigOption. May be empty for AI Providers
	// that omit it.
	ConfigID     string
	CurrentValue string
	Options      []SessionConfigSelectItem
}

type SessionConfigSelectItem struct {
	Description string `json:"description,omitempty"`
	Name        string `json:"name"`
	Value       string `json:"value"`
}

// ModelConfigSelect returns the model selector carried in ConfigOptions.
// Some ACP AI Providers expose model choices there instead of filling Models.
func (r *SessionResponse) ModelConfigSelect() *SessionConfigSelect {
	if sel := r.configSelect("model"); sel != nil {
		return sel
	}
	// Positional fallback: claude-agent-acp puts model at index 1 without
	// setting category.
	return r.configSelectAt(1)
}

// ModeConfigSelect returns the mode selector carried in ConfigOptions.
// Some ACP AI Providers expose mode choices there instead of filling Modes.
func (r *SessionResponse) ModeConfigSelect() *SessionConfigSelect {
	return r.configSelect("mode")
}

// ThoughtLevelConfigSelect returns the thought_level selector carried in
// ConfigOptions. Unlike mode, thought_level has no dedicated RPC, so callers
// drive it through SetSessionConfigOption using the select's ConfigID.
func (r *SessionResponse) ThoughtLevelConfigSelect() *SessionConfigSelect {
	return r.configSelect("thought_level")
}

func (r *SessionResponse) configSelect(category string) *SessionConfigSelect {
	if r == nil {
		return nil
	}
	for _, option := range r.ConfigOptions {
		if option.Category == category {
			if selectOption := option.selectOption(); selectOption != nil {
				return selectOption
			}
		}
	}
	return nil
}

// configSelectAt handles AI Providers that omit the category.
func (r *SessionResponse) configSelectAt(index int) *SessionConfigSelect {
	if r == nil || index < 0 || index >= len(r.ConfigOptions) {
		return nil
	}
	return r.ConfigOptions[index].selectOption()
}

func (option sessionConfigOption) selectOption() *SessionConfigSelect {
	if option.Type != "select" {
		return nil
	}
	result := &SessionConfigSelect{ConfigID: option.ID}
	if len(option.CurrentValue) > 0 && stdjson.Unmarshal(option.CurrentValue, &result.CurrentValue) != nil {
		return nil
	}
	var items []struct {
		SessionConfigSelectItem
		Options []SessionConfigSelectItem `json:"options"`
	}
	if stdjson.Unmarshal(option.Options, &items) != nil {
		return nil
	}
	for _, item := range items {
		if item.Options != nil {
			result.Options = append(result.Options, item.Options...)
		} else {
			result.Options = append(result.Options, item.SessionConfigSelectItem)
		}
	}
	if len(result.Options) == 0 {
		return nil
	}
	return result
}

// NewSession creates a fresh ACP session on this connection.
func (c *Conn) NewSession(ctx context.Context, workdir string) (*SessionResponse, error) {
	cwd, err := resolveCwd(workdir)
	if err != nil {
		return nil, err
	}
	resp, err := acpsdk.SendRequest[SessionResponse](c.conn, ctx, acpsdk.AgentMethodSessionNew, acpsdk.NewSessionRequest{
		Cwd:        cwd,
		McpServers: []acpsdk.McpServer{},
	})
	if err != nil {
		return nil, fmt.Errorf("acp new_session failed: %w, stderr: %s", err, c.stderrBuf.String())
	}
	logger.Debugf(ctx, "[ACP] session created: %s cwd=%s", resp.SessionID, cwd)
	return &resp, nil
}

// LoadSession restores an existing ACP session on this connection.
func (c *Conn) LoadSession(ctx context.Context, sessionID, workdir string) (*SessionResponse, error) {
	cwd, err := resolveCwd(workdir)
	if err != nil {
		return nil, err
	}
	resp, err := acpsdk.SendRequest[SessionResponse](c.conn, ctx, acpsdk.AgentMethodSessionLoad, acpsdk.LoadSessionRequest{
		SessionId:  SessionID(sessionID),
		Cwd:        cwd,
		McpServers: []acpsdk.McpServer{},
	})
	if err != nil {
		return nil, fmt.Errorf("acp load_session failed: %w, stderr: %s", err, c.stderrBuf.String())
	}
	logger.Debugf(ctx, "[ACP] session loaded: %s cwd=%s", sessionID, cwd)
	resp.SessionID = sessionID
	return &resp, nil
}

// SupportsResume reports whether the AI Provider advertised the
// sessionCapabilities.resume capability during initialize. When true, the
// reconnect path can use ResumeSession instead of LoadSession to restore the
// session without replaying conversation history.
func (c *Conn) SupportsResume() bool {
	return c.supportsResume
}

// ResumeSession restores an existing ACP session on this connection WITHOUT
// replaying conversation history. Unlike LoadSession (which the protocol
// requires to re-stream every prior turn via session/update notifications
// before responding), session/resume restores the subprocess-side context
// and returns once the session is ready — no replay events are emitted, so
// the caller's stream handler never sees stale historical output.
//
// Only valid when SupportsResume reports true. The SDK method is marked
// UNSTABLE; callers MUST gate on the advertised capability and fall back to
// LoadSession when resume is unavailable.
func (c *Conn) ResumeSession(ctx context.Context, sessionID, workdir string) (*SessionResponse, error) {
	cwd, err := resolveCwd(workdir)
	if err != nil {
		return nil, err
	}
	resp, err := acpsdk.SendRequest[SessionResponse](c.conn, ctx, acpsdk.AgentMethodSessionResume, acpsdk.ResumeSessionRequest{
		SessionId:  SessionID(sessionID),
		Cwd:        cwd,
		McpServers: []acpsdk.McpServer{},
	})
	if err != nil {
		return nil, fmt.Errorf("acp resume_session failed: %w, stderr: %s", err, c.stderrBuf.String())
	}
	logger.Debugf(ctx, "[ACP] session resumed: %s cwd=%s", sessionID, cwd)
	resp.SessionID = sessionID
	return &resp, nil
}

// PromptSlot is a held prompt slot on a Conn. While holding it, the caller
// has exclusive right to call SendPrompt on the underlying connection and is
// safely recorded as the connection's active prompt session. Callers install
// a stream handler AFTER acquiring the slot so that residue updates from the
// previous (cancelled) prompt cannot reach the new handler — see the race
// discussion in backend/services/aiprovider/acp/ai_provider.go.Run.
type PromptSlot struct {
	conn     *Conn
	sid      SessionID
	released bool
}

// AcquirePromptSlot best-effort cancels any active prompt on this connection,
// waits for the prompt semaphore, records this session as the active prompt,
// and returns a slot handle. The slot MUST be Released by the caller
// (typically via defer) before any other prompt on this connection can proceed.
//
// cancelActivePromptTimeout only bounds the SessionCancel RPC itself; waiting
// for the previous prompt to release promptSem is governed by ctx. In the
// service path, ACPAIProvider.runSem ensures the previous Run has already unwound
// its handler cleanup before the next Run reaches this method.
//
// Splitting slot acquisition from prompt send lets callers install a stream
// handler in the interval between "old prompt released the slot" and
// "subprocess receives new prompt text", closing the residue-delivery race
// described in ACPAIProvider.Run.
func (c *Conn) AcquirePromptSlot(ctx context.Context, sessionID SessionID) (*PromptSlot, error) {
	// Cancel the previous prompt under a bounded timeout decoupled from the
	// caller's ctx — using context.Background() here used to let a stuck
	// subprocess freeze the entire Stop / run-switch path. WithoutCancel +
	// timeout means: respect our own timeout, but do NOT inherit the
	// caller's cancellation (we still want to send the Cancel even when the
	// caller is in a Stop flow).
	cancelCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cancelActivePromptTimeout)
	c.CancelActivePrompt(cancelCtx)
	cancel()
	select {
	case c.promptSem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	c.setActiveSession(sessionID)
	return &PromptSlot{conn: c, sid: sessionID}, nil
}

// Release returns the slot to the connection. Idempotent — subsequent calls
// are no-ops — so callers can use both defer and explicit release.
func (s *PromptSlot) Release() {
	if s.released {
		return
	}
	s.released = true
	s.conn.clearActiveSession(s.sid)
	<-s.conn.promptSem
}

// SendPrompt sends the prompt text on the held slot and blocks until the
// AI Provider finishes the turn. The terminal response is returned to the caller:
// a successful JSON-RPC exchange can still represent an incomplete turn
// (cancelled, max_tokens, refusal, and so on). Must be called after
// AcquirePromptSlot and before Release.
func (s *PromptSlot) SendPrompt(ctx context.Context, text string) (PromptResult, error) {
	return acpsdk.SendRequest[PromptResult](s.conn.conn, ctx, acpsdk.AgentMethodSessionPrompt, acpsdk.PromptRequest{
		SessionId: s.sid,
		Prompt:    []acpsdk.ContentBlock{acpsdk.TextBlock(text)},
	})
}

// CancelSession sends a Cancel notification for the specified session.
func (c *Conn) CancelSession(ctx context.Context, sessionID SessionID) error {
	return c.conn.SendNotification(ctx, acpsdk.AgentMethodSessionCancel, acpsdk.CancelNotification{SessionId: sessionID})
}

// SetSessionMode switches the active mode for the session.
//
// The preferred path is the dedicated session/set_mode RPC, whose response
// carries no ConfigOptions — so on that path the returned SessionResponse has
// an empty ConfigOptions list (confirmation only, no refreshed option lists).
//
// Some ACP backends (notably antigravity-acp) do not implement session/set_mode
// and instead expose the mode as a generic config option. When session/set_mode
// is rejected as an unknown method (JSON-RPC -32601) and modeConfigID is
// non-empty, the switch is retried through SetSessionConfigOption keyed by that
// id; that path returns the full, freshly-linked ConfigOptions list. Pass
// modeConfigID="" to disable the fallback (any set_mode failure surfaces as-is).
func (c *Conn) SetSessionMode(ctx context.Context, sessionID SessionID, mode, modeConfigID string) (*SessionResponse, error) {
	resp, err := acpsdk.SendRequest[acpsdk.SetSessionModeResponse](c.conn, ctx, acpsdk.AgentMethodSessionSetMode, acpsdk.SetSessionModeRequest{
		SessionId: sessionID,
		ModeId:    acpsdk.SessionModeId(mode),
	})
	if err != nil {
		if isMethodNotFound(err) && modeConfigID != "" {
			logger.Infof(ctx, "[ACP] session/set_mode unsupported; setting mode via config option: configID=%s mode=%s", modeConfigID, mode)
			return c.SetSessionConfigOption(ctx, sessionID, modeConfigID, mode)
		}
		return nil, err
	}
	logger.Debugf(ctx, "[ACP] SetSessionMode mode=%s resp=%s", mode, json.String(resp))
	return &SessionResponse{SessionID: string(sessionID)}, nil
}

// isMethodNotFound reports whether err is a JSON-RPC "method not found"
// (-32601) response. Used to distinguish "this backend does not implement the
// RPC at all" (retry via a fallback) from a genuine call failure.
func isMethodNotFound(err error) bool {
	var rpcErr *acpsdk.RequestError
	if errors.As(err, &rpcErr) {
		return rpcErr.Code == -32601
	}
	return false
}

// SetSessionModel switches the active model for the session. The dedicated
// session/set_model RPC was removed from the ACP v1 schema, so model selection
// now always goes through the generic SetSessionConfigOption API keyed by the
// "model" config option. The response carries the full, freshly-linked
// ConfigOptions list, which is returned so callers can refresh model /
// thought_level selectors that changed as a side effect.
func (c *Conn) SetSessionModel(ctx context.Context, sessionID SessionID, modelID string) (*SessionResponse, error) {
	return c.SetSessionConfigOption(ctx, sessionID, "model", modelID)
}

// SetSessionThoughtLevel switches the active thought_level for the session.
// thought_level has no dedicated RPC, so it always goes through the generic
// SetSessionConfigOption API keyed by the config option id (e.g.
// "reasoning_effort") discovered from the session's ConfigOptions.
func (c *Conn) SetSessionThoughtLevel(ctx context.Context, sessionID SessionID, configID, value string) (*SessionResponse, error) {
	return c.SetSessionConfigOption(ctx, sessionID, configID, value)
}

// SetSessionConfigOption sets an arbitrary session config option by id. It is
// the single generic path for options that have no dedicated RPC — currently
// thought_level (e.g. "reasoning_effort") and mode on backends that reject
// session/set_mode (see SetSessionMode). The response carries the full,
// freshly-linked ConfigOptions list, returned so callers can refresh selectors
// that changed as a side effect.
func (c *Conn) SetSessionConfigOption(ctx context.Context, sessionID SessionID, configID, value string) (*SessionResponse, error) {
	resp, err := acpsdk.SendRequest[SessionResponse](c.conn, ctx, acpsdk.AgentMethodSessionSetConfigOption, acpsdk.SetSessionConfigOptionValueId{
		SessionId: sessionID,
		ConfigId:  acpsdk.SessionConfigId(configID),
		Value:     acpsdk.SessionConfigValueId(value),
	})
	if err != nil {
		return nil, err
	}
	logger.Debugf(ctx, "[ACP] SetSessionConfigOption configID=%s value=%s resp=%s", configID, value, json.String(resp))
	resp.SessionID = string(sessionID)
	return &resp, nil
}

func resolveCwd(workdir string) (string, error) {
	if workdir != "" {
		return workdir, nil
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("resolve cwd: %w", err)
	}
	return cwd, nil
}
