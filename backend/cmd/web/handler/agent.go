package handler

import (
	"context"
	"net/http"
	"os"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/services/auth"
	"github.com/fanlv/quartet/backend/types/model"
)

var agentErrorMappings = []httputil.ErrorMapping{
	{Err: agent.ErrNotFound, Status: http.StatusNotFound},
	{Err: agent.ErrConflict, Status: http.StatusConflict},
	{Err: agent.ErrInvalid, Status: http.StatusBadRequest},
	{Err: os.ErrNotExist, Status: http.StatusNotFound},
}

func (h *Handler) AgentList(_ context.Context, c *app.RequestContext) {
	principal, _ := CurrentPrincipal(c)
	if !h.authService.HasPermission(principal, auth.PermissionConfigRead) &&
		!h.authService.HasPermission(principal, auth.PermissionAgentRead) &&
		!h.authService.HasPermission(principal, auth.PermissionJobExecute) &&
		!h.authService.HasPermission(principal, auth.PermissionWorkflowRead) {
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "Agent list requires Agent, configuration, task execution, or workflow access"})
		return
	}
	h.writeAgentList(c)
}

func (h *Handler) writeAgentList(c *app.RequestContext) {
	entries, warnings := h.agents.List()
	principal, _ := CurrentPrincipal(c)
	if !h.authService.HasPermission(principal, auth.PermissionConfigRead) {
		warnings = nil
	}
	infos := make([]model.AgentSummary, 0, len(entries))
	for _, entry := range entries {
		infos = append(infos, entry.Summary())
	}
	c.JSON(http.StatusOK, model.ListAgentsResponse{Agents: infos, Warnings: warnings})
}

func (h *Handler) AgentGet(_ context.Context, c *app.RequestContext) {
	entry, err := h.agents.Get(c.Param("id"))
	if err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentSettings(c, entry)
}

func (h *Handler) writeAgentSettings(c *app.RequestContext, entry agent.Entry) {
	instructions, err := h.agents.Instructions(entry.Config.ID, entry.Config.InstructionsAsset)
	if err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	c.JSON(http.StatusOK, model.AgentSettingsResponse{
		AgentSummary: entry.Summary(),
		Instructions: instructions,
	})
}

func (h *Handler) AgentCreate(ctx context.Context, c *app.RequestContext) {
	var req model.AgentSettingsRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	h.saveAgent(ctx, c, "", req)
}

func (h *Handler) AgentUpdate(ctx context.Context, c *app.RequestContext) {
	var req model.AgentSettingsRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if req.ExpectedVersion == 0 {
		httputil.BadRequest(c, "expectedVersion is required")
		return
	}
	h.saveAgent(ctx, c, c.Param("id"), req)
}

func (h *Handler) saveAgent(ctx context.Context, c *app.RequestContext, id string, req model.AgentSettingsRequest) {
	var current agent.Entry
	if id != "" {
		var err error
		current, err = h.agents.Get(id)
		if err != nil {
			httputil.MapError(c, err, agentErrorMappings)
			return
		}
	}
	provider := current.Config.DefaultAIProvider
	modelID := current.Config.DefaultModel
	if req.DefaultAIProvider != nil && strings.TrimSpace(*req.DefaultAIProvider) != provider {
		provider = strings.TrimSpace(*req.DefaultAIProvider)
		modelID = ""
	}
	if req.DefaultModel != nil {
		modelID = strings.TrimSpace(*req.DefaultModel)
	}
	if provider != current.Config.DefaultAIProvider || modelID != current.Config.DefaultModel {
		release, acquired := h.acquireAIProviderSettingWrite(c, provider)
		if !acquired {
			return
		}
		defer release()
		if err := h.validateAgentDefaults(ctx, provider, modelID); err != nil {
			httputil.BadRequest(c, err.Error())
			return
		}
	}

	var next agent.Entry
	var err error
	if id == "" {
		next, err = h.agents.Create(req)
	} else {
		next, err = h.agents.Update(id, req)
	}
	if err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentSettings(c, next)
}

func (h *Handler) AgentDelete(_ context.Context, c *app.RequestContext) {
	if err := h.agents.Delete(c.Param("id")); err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "status": "ok"})
}

func (h *Handler) AgentSetMain(_ context.Context, c *app.RequestContext) {
	if err := h.agents.SetMain(c.Param("id")); err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentList(c)
}

func (h *Handler) AgentFavorite(_ context.Context, c *app.RequestContext) {
	var req model.UpdateAgentFavoriteRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if _, err := h.agents.SetFavorite(c.Param("id"), req.Favorite); err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentList(c)
}

func (h *Handler) AgentReorder(_ context.Context, c *app.RequestContext) {
	var req struct {
		AgentIDs []string `json:"agentIds"`
	}
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if err := h.agents.Reorder(req.AgentIDs); err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentList(c)
}

func (h *Handler) AgentRegenerateColors(_ context.Context, c *app.RequestContext) {
	if err := h.agents.RegenerateColors(); err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	h.writeAgentList(c)
}

func (h *Handler) AgentAvatar(_ context.Context, c *app.RequestContext) {
	principal, _ := CurrentPrincipal(c)
	if !h.authService.HasPermission(principal, auth.PermissionJobRead) &&
		!h.authService.HasPermission(principal, auth.PermissionAgentRead) &&
		!h.authService.HasPermission(principal, auth.PermissionConfigRead) &&
		!h.authService.HasPermission(principal, auth.PermissionWorkflowRead) {
		c.JSON(http.StatusForbidden, httputil.ErrResponse{Code: -1, Msg: "Agent avatar requires access to tasks, configuration, or workflows"})
		return
	}
	data, contentType, err := h.agents.Avatar(c.Param("id"), string(c.Query("asset")))
	if err != nil {
		httputil.MapError(c, err, agentErrorMappings)
		return
	}
	// The asset digest in the URL changes whenever the image bytes change.
	c.Header("Cache-Control", "private, max-age=31536000, immutable")
	c.Response.Header.Add("Vary", "Cookie")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Data(http.StatusOK, contentType, data)
}
