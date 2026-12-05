package acp

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	acpsdk "github.com/caelis-labs/acp-go-sdk"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/types/aiproviderstream"
)

// registeredHandler wraps aiproviderstream.StreamHandler with a per-session
// generation counter so a finishing Run that installed an earlier handler
// can distinguish "this handler is still mine" from "a newer Run has
// replaced it".
type registeredHandler struct {
	h   aiproviderstream.StreamHandler
	gen uint64
}

// sdkClient dispatches calls from the AI Provider and routes streaming updates
// to the handler registered for each session.
type sdkClient struct {
	onActivity    func()
	onAuthLink    func(string, string)
	loginRequired atomic.Bool

	mu       sync.Mutex
	handlers map[SessionID]*registeredHandler
}

func (c *sdkClient) handle(ctx context.Context, method string, raw json.RawMessage) (any, *acpsdk.RequestError) {
	inbound, _ := acpsdk.InboundInfoFromContext(ctx)
	if inbound.Kind == acpsdk.InboundNotification {
		switch method {
		case acpsdk.ClientMethodSessionUpdate:
			var params struct {
				SessionID SessionID       `json:"sessionId"`
				Update    json.RawMessage `json:"update"`
			}
			if err := json.Unmarshal(raw, &params); err != nil {
				return nil, acpsdk.NewInvalidParams(err.Error())
			}
			return nil, c.sessionUpdate(ctx, params.SessionID, params.Update)
		case acpsdk.ClientMethodElicitationComplete:
			return nil, nil
		}
		if strings.HasPrefix(method, "_") {
			c.onActivity()
			logger.Debugf(ctx, "[ACP] ignored extension notification: method=%s", method)
			return nil, nil
		}
		return nil, acpsdk.NewMethodNotFound(method)
	}

	switch method {
	case acpsdk.ClientMethodSessionRequestPermission:
		var params struct {
			Options []acpsdk.PermissionOption `json:"options"`
		}
		if err := json.Unmarshal(raw, &params); err != nil {
			return nil, acpsdk.NewInvalidParams(err.Error())
		}
		return c.requestPermission(ctx, params.Options), nil
	case acpsdk.ClientMethodElicitationCreate:
		return c.createElicitation(raw)
	default:
		return nil, acpsdk.NewMethodNotFound(method)
	}
}

func (c *sdkClient) createElicitation(raw json.RawMessage) (any, *acpsdk.RequestError) {
	var request struct {
		Mode    string `json:"mode"`
		URL     string `json:"url"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &request); err != nil {
		return nil, acpsdk.NewInvalidParams(err.Error())
	}
	if request.Mode == "url" && c.onAuthLink != nil {
		parsed, err := url.Parse(request.URL)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") {
			return nil, acpsdk.NewInvalidParams("ACP authentication returned an invalid authorization URL: " + request.URL)
		}
		c.onAuthLink(request.URL, request.Message)
		return map[string]string{"action": "accept"}, nil
	}
	c.loginRequired.Store(true)
	return map[string]string{"action": "decline"}, nil
}

// SetStreamHandler installs the handler for the given session and returns
// a generation number. Pair with ClearStreamHandlerIfGen so a finishing
// Run cannot clear a newer Run's handler.
func (c *Conn) SetStreamHandler(sid SessionID, h aiproviderstream.StreamHandler) uint64 {
	c.client.mu.Lock()
	defer c.client.mu.Unlock()
	existing, ok := c.client.handlers[sid]
	if !ok {
		existing = &registeredHandler{}
		c.client.handlers[sid] = existing
	}
	existing.h = h
	existing.gen++
	return existing.gen
}

// ClearStreamHandlerIfGen clears the handler only if the generation still
// matches, avoiding a race where a finishing Run clears a newer Run's
// handler.
func (c *Conn) ClearStreamHandlerIfGen(sid SessionID, gen uint64) {
	c.client.mu.Lock()
	defer c.client.mu.Unlock()
	existing, ok := c.client.handlers[sid]
	if !ok {
		return
	}
	if existing.gen == gen {
		existing.h = nil
	}
}

// RemoveSession drops the session's registry entry entirely. Call when the
// session is closed or the owning AI Provider is torn down.
func (c *Conn) RemoveSession(sid SessionID) {
	c.client.mu.Lock()
	delete(c.client.handlers, sid)
	c.client.mu.Unlock()
}

func (c *sdkClient) requestPermission(ctx context.Context, options []acpsdk.PermissionOption) acpsdk.RequestPermissionResponse {
	logger.Debugf(ctx, "[ACP][RequestPermission] options=%d", len(options))
	// Prefer AllowAlways to avoid repeated prompts; fall back to AllowOnce.
	var fallback acpsdk.PermissionOptionId
	if len(options) > 0 {
		fallback = options[0].OptionId
	}
	var allowOnce acpsdk.PermissionOptionId
	for _, option := range options {
		switch option.Kind {
		case acpsdk.PermissionOptionKindAllowAlways:
			return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected(option.OptionId)}
		case acpsdk.PermissionOptionKindAllowOnce:
			if allowOnce == "" {
				allowOnce = option.OptionId
			}
		}
	}
	if allowOnce != "" {
		fallback = allowOnce
	}
	if len(options) > 0 {
		return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeSelected(fallback)}
	}
	return acpsdk.RequestPermissionResponse{Outcome: acpsdk.NewRequestPermissionOutcomeCancelled()}
}

// sessionUpdate runs in pipe order. The connection waits for earlier
// notifications before delivering the prompt response.
func (c *sdkClient) sessionUpdate(ctx context.Context, sid SessionID, raw json.RawMessage) *acpsdk.RequestError {
	start := time.Now()
	c.onActivity()

	c.mu.Lock()
	var handler aiproviderstream.StreamHandler
	if registered := c.handlers[sid]; registered != nil {
		handler = registered.h
	}
	c.mu.Unlock()
	if handler == nil {
		return nil
	}

	// Decode only fields used by Quartet. Some peers send string-valued
	// tool location lines or add fields to the standard update.
	var update struct {
		Kind       string                `json:"sessionUpdate"`
		Content    json.RawMessage       `json:"content"`
		ToolCallID string                `json:"toolCallId"`
		Title      string                `json:"title"`
		Status     acpsdk.ToolCallStatus `json:"status"`
		RawInput   json.RawMessage       `json:"rawInput"`
		Used       int                   `json:"used"`
	}
	if err := json.Unmarshal(raw, &update); err != nil {
		return acpsdk.NewInvalidParams(err.Error())
	}
	switch update.Kind {
	case "agent_message_chunk", "agent_thought_chunk":
		var content textContent
		if err := json.Unmarshal(update.Content, &content); err != nil {
			return acpsdk.NewInvalidParams(err.Error())
		}
		if content.Type == "text" {
			if update.Kind == "agent_message_chunk" {
				handler.OnMessageChunk(content.Text)
			} else {
				handler.OnThoughtChunk(content.Text)
			}
		}
	case "tool_call", "tool_call_update":
		isNewCall := update.Kind == "tool_call"
		if isNewCall {
			handler.OnToolCall(update.ToolCallID, update.Title)
		}
		terminal := update.Status == acpsdk.ToolCallStatusCompleted || update.Status == acpsdk.ToolCallStatusFailed
		input := extractToolCallInput(update.RawInput)
		// Kimi mirrors cumulative arguments in content when rawInput is
		// absent. Terminal content is the result, even on a one-shot call.
		if input == "" && !terminal &&
			(!isNewCall || update.Status == acpsdk.ToolCallStatusPending || update.Status == acpsdk.ToolCallStatusInProgress) {
			input = extractToolCallContent(update.Content)
		}
		if input != "" {
			handler.OnToolCallArgsSnapshot(update.ToolCallID, input)
		}
		if terminal {
			status := aiproviderstream.ToolCallStatusCompleted
			if update.Status == acpsdk.ToolCallStatusFailed {
				status = aiproviderstream.ToolCallStatusFailed
			}
			content := extractToolCallContent(update.Content)
			logger.Debugf(ctx, "[ACP] tool_call_terminal: sid=%s toolID=%s status=%s contentLen=%d",
				sid, update.ToolCallID, update.Status, len(content))
			handler.OnToolCallUpdate(update.ToolCallID, content, status)
		}
	case "usage_update":
		if update.Used > 0 {
			handler.OnTokenUsage(update.Used)
			logger.Debugf(ctx, "[ACP] usage_update: sid=%s used=%d", sid, update.Used)
		}
	default:
		logger.Debugf(ctx, "[ACP] session update: sid=%s kind=%s", sid, update.Kind)
	}

	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		logger.Warnf(ctx, "[ACP] SessionUpdate handler slow: sid=%s elapsed=%v", sid, elapsed)
	}
	return nil
}

type textContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func extractToolCallInput(raw []byte) string {
	input := strings.TrimSpace(string(raw))
	if input == "" || input == "null" {
		return ""
	}
	return input
}

func extractToolCallContent(raw json.RawMessage) string {
	var contents []struct {
		Type    string      `json:"type"`
		Content textContent `json:"content"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &contents) != nil {
		return ""
	}
	var parts []string
	for _, item := range contents {
		if item.Type == "content" && item.Content.Type == "text" {
			parts = append(parts, item.Content.Text)
		}
	}
	return strings.Join(parts, "\n")
}
