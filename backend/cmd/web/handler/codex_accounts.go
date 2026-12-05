package handler

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/aiprovider/codexaccounts"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) saveCodexCredentials(ctx context.Context) {
	if h.codexAccounts == nil {
		return
	}
	if _, err := h.codexAccounts.List(context.WithoutCancel(ctx)); err != nil {
		logger.Warnf(ctx, "[codex.accounts] save live credentials after execution: %v", err)
	}
}

func (h *Handler) acquireCodexAccountUpdate(ctx context.Context, force bool) (func(), error) {
	release, err := h.aiProviderExecutions.beginMaintenance("codex", force)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", codexaccounts.ErrConflict, err)
	}
	if force && h.aiProviderAuthentication != nil {
		if err := h.aiProviderAuthentication.CancelAIProvider(ctx, "codex"); err != nil {
			release()
			return nil, fmt.Errorf("%w: %v", codexaccounts.ErrConflict, err)
		}
	}
	releaseRuntime, err := pkgacp.BeginRuntimeMaintenance(ctx, "codex", force)
	if err != nil {
		release()
		return nil, fmt.Errorf("%w: %v", codexaccounts.ErrConflict, err)
	}
	h.acpAIProviderService.DeleteByAIProvider("codex")
	return func() { releaseRuntime(); release() }, nil
}

func (h *Handler) invalidateCodexAccount(ctx context.Context) error {
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		return err
	}
	// Credential changes invalidate in-flight results just as environment
	// changes do. The version is bumped without changing any environment values.
	if _, err := h.settingsService.StageACPEnvVars("codex", settings.ACPEnvVars["codex"]); err != nil {
		return err
	}
	return h.acpProbeCache.InvalidateAIProviderAndPersist(ctx, "codex")
}

func (h *Handler) CodexAccountList(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	result, err := h.codexAccounts.List(ctx)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	h.decorateCodexAccounts(ctx, result)
	c.JSON(http.StatusOK, result)
}

func (h *Handler) CodexAccountUsage(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	accountID := c.Param("accountId")
	revisionKey := "live_revision"
	if accountID != "" {
		revisionKey = "revision"
	}
	revision := c.Query(revisionKey)
	if revision == "" {
		httputil.BadRequest(c, revisionKey+" is required")
		return
	}
	var result *model.CodexAccountUsageResponse
	var err error
	if accountID == "" {
		result, err = h.codexAccounts.CurrentUsage(ctx, revision)
	} else {
		result, err = h.codexAccounts.SavedUsage(ctx, accountID, revision)
	}
	if err != nil {
		if errors.Is(err, codexaccounts.ErrConflict) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.InternalErrorLog(ctx, c, "codex.accounts.usage", err)
		}
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *Handler) CodexAccountReset(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var request model.CodexAccountResetRequest
	if err := c.BindJSON(&request); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	if request.LiveRevision == "" {
		httputil.BadRequest(c, "live_revision is required")
		return
	}
	result, err := h.codexAccounts.RedeemReset(ctx, request)
	if err != nil {
		switch {
		case errors.Is(err, codexaccounts.ErrInvalidReset):
			httputil.BadRequest(c, err.Error())
		case errors.Is(err, codexaccounts.ErrConflict):
			httputil.Conflict(c, err.Error())
		default:
			httputil.InternalErrorLog(ctx, c, "codex.accounts.reset", err)
		}
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *Handler) CodexAccountMutate(ctx context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var request model.CodexAccountMutation
	if err := c.BindJSON(&request); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	action := c.Param("action")
	if c.Request.Header.IsDelete() {
		action = "delete"
	}
	if c.Request.Header.IsPut() {
		action = "update"
	}
	result, err := h.codexAccounts.Mutate(ctx, action, c.Param("accountId"), request)
	if err != nil {
		if errors.Is(err, codexaccounts.ErrConflict) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.BadRequest(c, err.Error())
		}
		return
	}
	if action == "activate" || action == "restore" || action == "update" || action == "capture" {
		binding, found, resolveErr := h.aiProviderCatalog.ResolveBinding(ctx, "codex", "")
		if resolveErr != nil {
			result.Warning = resolveErr.Error()
		} else if found {
			h.validateBindingAsyncWithExecution(h.rootCtx, binding, h.settingsService.GetACPEnvVersion("codex"))
		}
	}
	h.decorateCodexAccounts(ctx, result)
	c.JSON(http.StatusOK, result)
}

func (h *Handler) decorateCodexAccounts(ctx context.Context, result *model.CodexAccountResponse) {
	result.Current.Availability = "pending_validation"
	binding, found, err := h.aiProviderCatalog.ResolveBinding(ctx, "codex", "")
	if err != nil {
		result.Current.Availability = "unavailable"
		result.Current.ValidationError = err.Error()
		return
	}
	if !found {
		result.Current.Availability = "unavailable"
		result.Current.ValidationError = "Codex AI Provider does not exist"
		return
	}
	if entry, ok := probe.CachedAIProviderValidation("codex", binding.Revision, h.settingsService.GetACPEnvVersion("codex")); ok {
		result.Current.Availability = entry.Availability()
		result.Current.ValidationError, result.Current.ValidatedAt = entry.Error, entry.RefreshedAt
	} else {
		h.validateBindingAsyncWithExecution(h.rootCtx, binding, h.settingsService.GetACPEnvVersion("codex"))
	}
}

func (h *Handler) CodexAccountLogin(_ context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	var request model.CodexAccountMutation
	if err := c.BindJSON(&request); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	login, err := h.codexAccounts.Login(request)
	if err != nil {
		if errors.Is(err, codexaccounts.ErrConflict) {
			httputil.Conflict(c, err.Error())
		} else {
			httputil.BadRequest(c, err.Error())
		}
		return
	}
	c.JSON(http.StatusOK, model.CodexAccountLoginResponse{Login: login})
}

func (h *Handler) CodexAccountLoginState(_ context.Context, c *app.RequestContext) {
	c.Header("Cache-Control", "no-store")
	login, err := h.codexAccounts.ReadLogin(c.Param("loginId"))
	if err != nil {
		httputil.NotFound(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, model.CodexAccountLoginResponse{Login: login})
}

func (h *Handler) CodexAccountLoginCancel(_ context.Context, c *app.RequestContext) {
	if err := h.codexAccounts.CancelLogin(c.Param("loginId")); err != nil {
		httputil.NotFound(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}
