package handler

import (
	"context"
	"fmt"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

// SetACPConfig applies an ACP live-config switch (model / mode / thought_level)
// and returns the refreshed selector lists. With a sessionId it switches on
// that session's live ACP AI Provider and persists the new selection to the session;
// without one it updates and refreshes the Home selector cache for aiProviderType.
func (h *Handler) SetACPConfig(ctx context.Context, c *app.RequestContext) {
	var req model.SetACPConfigRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	switch req.Target {
	case model.ACPConfigTargetModel, model.ACPConfigTargetMode, model.ACPConfigTargetThoughtLevel:
	default:
		httputil.BadRequest(c, fmt.Sprintf("invalid target %q", req.Target))
		return
	}

	var (
		state *model.ACPConfigState
		err   error
	)
	if req.SessionID != "" {
		state, err = h.setACPConfigForSession(ctx, &req)
	} else {
		state, err = h.setACPConfigPreview(ctx, &req)
	}
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "[acp.config] set", err)
		return
	}

	c.JSON(http.StatusOK, model.SetACPConfigResponse{ACPConfigState: *state})
}

// setACPConfigForSession applies the switch on the session's live ACP AI Provider
// and persists the new selection so the next Run re-applies it after
// reconnect / restart.
func (h *Handler) setACPConfigForSession(ctx context.Context, req *model.SetACPConfigRequest) (*model.ACPConfigState, error) {
	s, ok := h.lookupSession(req.SessionID)
	if !ok {
		return nil, fmt.Errorf("session not found: %s", req.SessionID)
	}
	ss, err := h.getOrCreateSessionService(s.WorkspaceID, s.JobID)
	if err != nil {
		return nil, fmt.Errorf("get session service: %w", err)
	}
	releaseExecution, err := h.acquireSessionExecution(ctx, s)
	if err != nil {
		return nil, err
	}
	defer releaseExecution()
	binding, err := h.ensureSessionAIProviderBinding(ctx, ss, s)
	if err != nil {
		return nil, err
	}
	runtimeKey := binding.RuntimeKey

	switch req.Target {
	case model.ACPConfigTargetModel:
		state, err := h.acpAIProviderService.SetModel(ctx, ss, s.WorkspaceID, s.JobID, s.ID, runtimeKey, s.Workdir, req.Model)
		if err != nil {
			return nil, err
		}
		probe.CacheACPConfigState(runtimeKey, req.Target, req.Model, s.ACPMode, s.ACPThoughtLevel, state)
		if err := ss.UpdateModelID(s.ID, req.Model); err != nil {
			logger.Errorf(ctx, "[acp.config] persist model failed: sessionId=%s err=%v", s.ID, err)
		}
		return state, nil
	case model.ACPConfigTargetMode:
		state, err := h.acpAIProviderService.SetMode(ctx, ss, s.WorkspaceID, s.JobID, s.ID, runtimeKey, s.Workdir, req.Mode)
		if err != nil {
			return nil, err
		}
		probe.CacheACPConfigState(runtimeKey, req.Target, s.ModelID, req.Mode, s.ACPThoughtLevel, state)
		if err := ss.UpdateACPMode(s.ID, req.Mode); err != nil {
			logger.Errorf(ctx, "[acp.config] persist mode failed: sessionId=%s err=%v", s.ID, err)
		}
		return state, nil
	case model.ACPConfigTargetThoughtLevel:
		state, err := h.acpAIProviderService.SetThoughtLevel(ctx, ss, s.WorkspaceID, s.JobID, s.ID, runtimeKey, s.Workdir, req.ThoughtLevel)
		if err != nil {
			return nil, err
		}
		probe.CacheACPConfigState(runtimeKey, req.Target, s.ModelID, s.ACPMode, req.ThoughtLevel, state)
		if err := ss.UpdateACPThoughtLevel(s.ID, req.ThoughtLevel); err != nil {
			logger.Errorf(ctx, "[acp.config] persist thought_level failed: sessionId=%s err=%v", s.ID, err)
		}
		return state, nil
	}
	return nil, fmt.Errorf("invalid target %q", req.Target)
}

// setACPConfigPreview runs a Home (session-less) cache selection. Cache hits
// return immediately and refresh asynchronously; misses probe synchronously.
func (h *Handler) setACPConfigPreview(ctx context.Context, req *model.SetACPConfigRequest) (*model.ACPConfigState, error) {
	if req.AIProviderType == "" {
		return nil, fmt.Errorf("aiProviderType is required for a session-less config switch")
	}
	resolved, found, err := h.aiProviderCatalog.Resolve(ctx, req.AIProviderType)
	if err != nil {
		return nil, fmt.Errorf("resolve AI Provider %q for config preview failed: %w", req.AIProviderType, err)
	}
	if !found {
		return nil, fmt.Errorf("resolve AI Provider %q for config preview failed: AI Provider does not exist", req.AIProviderType)
	}
	if resolved.Deprecated || resolved.Lifecycle != model.AIProviderLifecycleActive {
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot preview ACP config: deprecated=%t lifecycle=%q",
			resolved.AIProviderID,
			resolved.Revision,
			resolved.Deprecated,
			resolved.Lifecycle,
		)
	}
	releaseExecution, acquired := h.aiProviderExecutions.acquireExecution(resolved.AIProviderID)
	if !acquired {
		return nil, fmt.Errorf(
			"AIProviderID %q revision %q cannot preview ACP config: AI Provider deletion is in progress",
			resolved.AIProviderID,
			resolved.Revision,
		)
	}
	binding := model.AIProviderRuntimeBinding{
		AIProviderID: resolved.AIProviderID,
		Revision:     resolved.Revision,
		RuntimeKey:   resolved.RuntimeKey,
		Definition:   resolved.Definition,
	}
	if err := h.ensureBindingAvailable(ctx, binding); err != nil {
		releaseExecution()
		return nil, err
	}
	sel := probe.PreviewSelection{
		Model:        req.Model,
		Mode:         req.Mode,
		ThoughtLevel: req.ThoughtLevel,
	}
	switch req.Target {
	case model.ACPConfigTargetModel:
		sel.Target = probe.PreviewTargetModel
	case model.ACPConfigTargetMode:
		sel.Target = probe.PreviewTargetMode
	case model.ACPConfigTargetThoughtLevel:
		sel.Target = probe.PreviewTargetThoughtLevel
	}
	return probe.PreviewSetConfig(ctx, binding.RuntimeKey, sel, releaseExecution)
}
