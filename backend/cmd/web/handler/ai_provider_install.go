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

// AIProviderInstallCandidates lists built-in AI Providers that are not installed and not
// deprecated, with their preset install method and instructions. Manual-only
// entries are included (the UI shows their guide instead of an install
// button).
func (h *Handler) AIProviderInstallCandidates(ctx context.Context, c *app.RequestContext) {
	checker := aiproviderinstall.Checker{}
	platform := aiproviderinstall.CurrentPlatform()
	candidates := make([]model.AIProviderInstallCandidate, 0)
	for _, a := range probe.KnownACPAIProviders {
		if a.Deprecated {
			continue
		}
		status := checker.Check(aiproviderinstall.Definition{Bin: a.Bin, ACPProgram: a.ACPProgram})
		if status.Installed {
			continue
		}
		candidates = append(candidates, model.AIProviderInstallCandidate{
			AIProviderID:    a.AIProviderID,
			Bin:             a.Bin,
			ACPProgram:      a.ACPProgram,
			Command:         a.Command,
			DisplayName:     a.DisplayName,
			IconURL:         IconCacheURL(a.IconURL),
			InstallMethod:   string(a.Install.Method),
			InstallCommands: a.Install.StepDisplays(platform),
			Instructions:    a.Install.Instructions,
			AutoInstallable: a.Install.AutoInstallable(platform),
		})
	}
	c.JSON(http.StatusOK, model.AIProviderInstallCandidatesResponse{Code: 0, Candidates: candidates})
}

// AIProviderInstall runs the preset install flow for one built-in AI Provider. The
// request only carries an AIProviderID; the executed commands always come from the
// catalog. The executed steps' full output, the install recheck, and the ACP
// validation result are returned verbatim in the result payload.
func (h *Handler) AIProviderInstall(ctx context.Context, c *app.RequestContext) {
	var req model.AIProviderInstallRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	if req.AIProviderID == "" {
		httputil.BadRequest(c, "ai_provider_id is required")
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, req.AIProviderID)
	if !ok {
		return
	}
	defer release()
	if h.aiProviderAuthentication != nil {
		if err := h.aiProviderAuthentication.CancelAIProvider(ctx, req.AIProviderID); err != nil {
			httputil.Conflict(c, err.Error())
			return
		}
	}

	result, err := h.acpProbeCache.InstallBuiltinAIProvider(ctx, req.AIProviderID)
	if err != nil {
		switch {
		case errors.Is(err, probe.ErrUnknownAIProviderID):
			httputil.BadRequest(c, err.Error())
		case errors.Is(err, probe.ErrAIProviderDeprecated), errors.Is(err, probe.ErrManualInstallOnly):
			httputil.BadRequest(c, err.Error())
		case errors.Is(err, aiproviderinstall.ErrInstallInFlight):
			httputil.Conflict(c, err.Error())
		default:
			httputil.InternalErrorLog(ctx, c, "aiProvider.install", err)
		}
		return
	}
	h.aiProviderVersions.Invalidate()
	c.JSON(http.StatusOK, model.AIProviderInstallResponse{Code: 0, Result: result})
}

// AIProviderUninstall runs the platform-specific automatic uninstall flow for one
// built-in AI Provider. The request only carries the AIProviderID in the route; every
// executed command is declared by the catalog. The
// executed steps' full output and the post-uninstall recheck are returned
// verbatim in the result payload.
func (h *Handler) AIProviderUninstall(ctx context.Context, c *app.RequestContext) {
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

	result, err := h.acpProbeCache.UninstallBuiltinAIProvider(ctx, aiProviderID)
	if err != nil {
		switch {
		case errors.Is(err, probe.ErrUnknownAIProviderID), errors.Is(err, probe.ErrNotUninstallable):
			httputil.BadRequest(c, err.Error())
		case errors.Is(err, aiproviderinstall.ErrInstallInFlight):
			httputil.Conflict(c, err.Error())
		default:
			httputil.InternalErrorLog(ctx, c, "aiProvider.uninstall", err)
		}
		return
	}
	h.aiProviderVersions.Invalidate()
	c.JSON(http.StatusOK, model.AIProviderInstallResponse{Code: 0, Result: result})
}
