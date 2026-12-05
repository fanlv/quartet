package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/aiprovider/authentication"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) AIProviderAuthenticationInfo(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	info, err := h.aiProviderAuthentication.Info(ctx, c.Param("aiProviderId"))
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, info)
}

func (h *Handler) StartAIProviderAuthentication(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var request model.AIProviderAuthRequest
	if err := c.BindJSON(&request); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	attempt, err := h.aiProviderAuthentication.Start(ctx, c.Param("aiProviderId"), request)
	if err != nil {
		if errors.Is(err, authentication.ErrInProgress) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.BadRequest(c, err.Error())
		}
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "attempt": attempt})
}

func (h *Handler) AIProviderAuthenticationAttempt(_ context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	attempt, err := h.aiProviderAuthentication.Read(c.Param("aiProviderId"), c.Param("attemptId"))
	if err != nil {
		httputil.NotFound(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "attempt": attempt})
}

func (h *Handler) CancelAIProviderAuthentication(_ context.Context, c *app.RequestContext) {
	if err := h.aiProviderAuthentication.Cancel(c.Param("aiProviderId"), c.Param("attemptId")); err != nil {
		httputil.NotFound(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}
