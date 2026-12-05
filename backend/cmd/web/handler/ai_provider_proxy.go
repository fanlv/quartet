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
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/aiproviderproxy"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) AIProviderProxyStatus(_ context.Context, c *app.RequestContext) {
	status := h.aiProviderProxy.Status()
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

func (h *Handler) StartAIProviderProxyOperation(_ context.Context, c *app.RequestContext) {
	var action aiproviderproxy.Action
	if err := c.BindJSON(&action); err != nil {
		// The request may include a subscription URL with a bearer token.
		httputil.BadRequest(c, "invalid proxy operation request body")
		return
	}
	if err := h.aiProviderProxy.Start(action); err != nil {
		if errors.Is(err, aiproviderproxy.ErrBusy) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.BadRequest(c, err.Error())
		}
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, h.aiProviderProxy.Status())
}

func (h *Handler) CancelAIProviderProxyDownload(_ context.Context, c *app.RequestContext) {
	if err := h.aiProviderProxy.CancelWarpDownload(c.Param("operationId")); err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusAccepted, h.aiProviderProxy.Status())
}

func (h *Handler) DeleteAIProviderProxySubscription(_ context.Context, c *app.RequestContext) {
	if err := h.aiProviderProxy.Delete(c.Param("subscriptionId")); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, h.aiProviderProxy.Status())
}

func (h *Handler) GetAIProviderProxyBinding(_ context.Context, c *app.RequestContext) {
	aiProviderID := probe.ACPAIProviderEnvKey(c.Param("aiProviderId"))
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	binding := model.AIProviderProxyBinding{
		AIProviderProxySummary: h.aiProviderProxy.Summary(),
		Bound:                  settings.ACPProxyBindings[aiProviderID],
	}
	if binding.Bound {
		env := h.settingsService.GetACPEnvVars(aiProviderID)
		binding.BypassAll = slices.Contains(strings.Split(env["NO_PROXY"], ","), "*")
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, binding)
}

func (h *Handler) SaveAIProviderProxyBinding(ctx context.Context, c *app.RequestContext) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	var request struct {
		Bound *bool `json:"bound"`
	}
	if err := c.BindJSON(&request); err != nil || request.Bound == nil {
		httputil.BadRequest(c, "bound must be a boolean")
		return
	}
	if *request.Bound {
		summary := h.aiProviderProxy.Summary()
		if summary.Status != "ready" {
			message := "start the Quartet proxy before applying it to an AI Provider"
			if summary.Error != "" {
				message += ": " + summary.Error
			}
			httputil.Conflict(c, message)
			return
		}
	}
	releaseManagement, err := customAIProviderManagement.reserve("save-environment", aiProviderID, nil)
	if err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	defer releaseManagement()
	release, ok := h.acquireAIProviderSettingWrite(c, aiProviderID)
	if !ok {
		return
	}
	defer release()
	version, changed, err := h.settingsService.SaveACPProxyBinding(aiProviderID, *request.Bound)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	h.writeAIProviderEnvSaveResult(ctx, c, aiProviderID, version, changed)
}
