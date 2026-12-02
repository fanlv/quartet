package handler

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/agent/probe"
	"github.com/fanlv/quartet/backend/services/agentproxy"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) AgentProxyStatus(_ context.Context, c *app.RequestContext) {
	status := h.agentProxy.Status()
	data, err := json.Marshal(status)
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	if status.Warp != nil && status.Warp.LoginPending {
		c.Header("Cache-Control", "no-store")
		c.Data(http.StatusOK, "application/json", data)
		return
	}
	etag := fmt.Sprintf(`W/"%x"`, sha256.Sum256(data))
	c.Header("Cache-Control", "private, no-cache")
	c.Header("ETag", etag)
	if string(c.GetHeader("If-None-Match")) == etag {
		c.SetStatusCode(http.StatusNotModified)
		return
	}
	c.Data(http.StatusOK, "application/json", data)
}

func (h *Handler) StartAgentProxyOperation(_ context.Context, c *app.RequestContext) {
	var action agentproxy.Action
	if err := c.BindJSON(&action); err != nil {
		// The request may include a subscription URL with a bearer token.
		httputil.BadRequest(c, "invalid proxy operation request body")
		return
	}
	if err := h.agentProxy.Start(action); err != nil {
		if errors.Is(err, agentproxy.ErrBusy) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.BadRequest(c, err.Error())
		}
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, h.agentProxy.Status())
}

func (h *Handler) CancelAgentProxyDownload(_ context.Context, c *app.RequestContext) {
	if err := h.agentProxy.CancelWarpDownload(c.Param("operationId")); err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, h.agentProxy.Status())
}

func (h *Handler) DeleteAgentProxySubscription(_ context.Context, c *app.RequestContext) {
	if err := h.agentProxy.Delete(c.Param("subscriptionId")); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, h.agentProxy.Status())
}

func (h *Handler) GetAgentProxyBinding(_ context.Context, c *app.RequestContext) {
	agentID := probe.ACPAgentEnvKey(c.Param("agentId"))
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	binding := model.AgentProxyBinding{
		AgentProxySummary: h.agentProxy.Summary(),
		Bound:             settings.ACPProxyBindings[agentID],
	}
	if binding.Bound {
		env := h.settingsService.GetACPEnvVars(agentID)
		binding.BypassAll = slices.Contains(strings.Split(env["NO_PROXY"], ","), "*")
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, binding)
}

func (h *Handler) SaveAgentProxyBinding(ctx context.Context, c *app.RequestContext) {
	agentID := strings.TrimSpace(c.Param("agentId"))
	var request struct {
		Bound *bool `json:"bound"`
	}
	if err := c.BindJSON(&request); err != nil || request.Bound == nil {
		httputil.BadRequest(c, "bound must be a boolean")
		return
	}
	if *request.Bound {
		summary := h.agentProxy.Summary()
		if summary.Status != "ready" {
			message := "start the Quartet proxy before applying it to an Agent"
			if summary.Error != "" {
				message += ": " + summary.Error
			}
			httputil.Conflict(c, message)
			return
		}
	}
	releaseManagement, err := customAgentManagement.reserve("save-environment", agentID, nil)
	if err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	defer releaseManagement()
	release, ok := h.acquireAgentSettingWrite(c, agentID)
	if !ok {
		return
	}
	defer release()
	version, changed, err := h.settingsService.SaveACPProxyBinding(agentID, *request.Bound)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	h.writeAgentEnvSaveResult(ctx, c, agentID, version, changed)
}
