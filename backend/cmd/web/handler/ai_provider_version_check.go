package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

// AIProviderVersionCheck returns the installed component versions for the AI Provider
// management directory. `force=1` bypasses the short process-local cache for
// the explicit "check again" action in the UI.
func (h *Handler) AIProviderVersionCheck(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	force := string(c.Query("force")) == "1"
	aiProviders, checkedAt, err := h.aiProviderVersions.Check(ctx, force)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.versions", err)
		return
	}
	c.JSON(http.StatusOK, model.AIProviderVersionCheckResponse{
		Code:        0,
		CheckedAt:   checkedAt,
		AIProviders: aiProviders,
	})
}

// AIProviderUpgrade re-runs one installed built-in AI Provider's catalog-controlled
// install flow. No command or package name is accepted from the client.
func (h *Handler) AIProviderUpgrade(ctx context.Context, c *app.RequestContext) {
	aiProviderID := c.Param("aiProviderId")
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, aiProviderID)
	if !ok {
		return
	}
	defer release()
	if h.aiProviderAuthentication != nil {
		if err := h.aiProviderAuthentication.CancelAIProvider(ctx, aiProviderID); err != nil {
			httputil.Conflict(c, err.Error())
			return
		}
	}

	result, err := h.acpProbeCache.UpgradeBuiltinAIProvider(ctx, aiProviderID)
	if err != nil {
		switch {
		case errors.Is(err, probe.ErrUnknownAIProviderID),
			errors.Is(err, probe.ErrAIProviderDeprecated),
			errors.Is(err, probe.ErrManualInstallOnly),
			errors.Is(err, probe.ErrAIProviderNotInstalled):
			httputil.BadRequest(c, err.Error())
		case errors.Is(err, aiproviderinstall.ErrInstallInFlight):
			httputil.Conflict(c, err.Error())
		default:
			httputil.InternalErrorLog(ctx, c, "aiProvider.upgrade", err)
		}
		return
	}
	h.aiProviderVersions.Invalidate()
	c.JSON(http.StatusOK, model.AIProviderInstallResponse{Code: 0, Result: result})
}
