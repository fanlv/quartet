package handler

import (
	"context"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/auth"
	"github.com/fanlv/quartet/backend/types/model"
)

func (h *Handler) AIProviderList(ctx context.Context, c *app.RequestContext) {
	_, err := h.acpProbeCache.LoadPersisted(ctx)
	// Every list request attempts a live refresh. It never delays this response;
	// concurrent requests coalesce into the refresh already in flight.
	h.acpProbeCache.RefreshAsync(ctx)
	if err != nil {
		logger.Errorf(ctx, "[AI Provider.list] load persisted ACP cache failed: %v", err)
		httputil.InternalError(c, err.Error())
		return
	}

	aiProviderList := make([]model.AIProviderInfo, 0)
	for _, a := range probe.InstalledACPAIProviders() {
		binding := catalog.BindingForBuiltin(a)
		envVersion := h.settingsService.GetACPEnvVersion(a.AIProviderID)
		validation, matched := probe.CachedAIProviderValidation(a.AIProviderID, binding.Revision, envVersion)
		availability := "pending_validation"
		available := false
		if matched {
			if validation.Refreshing && validation.RefreshedAt == 0 {
				availability = "validating"
			} else if validation.Success {
				availability = "available"
				available = true
			} else {
				availability = validation.Availability()
			}
		}
		capabilities := []string{"acp"}
		if a.SupportsHeadlessPrint {
			capabilities = append(capabilities, "headless_print")
		}
		info := model.AIProviderInfo{
			AIProviderID:  a.AIProviderID,
			Revision:      binding.Revision,
			Type:          a.AIProviderID,
			EnvKey:        probe.ACPAIProviderEnvKey(a.Command),
			ModelID:       "",
			DisplayName:   a.DisplayName,
			IconURL:       IconCacheURL(a.IconURL),
			Availability:  availability,
			Available:     available,
			Refreshing:    validation.Refreshing,
			Error:         validation.Error,
			Capabilities:  capabilities,
			Models:        validation.Models,
			Modes:         validation.Modes,
			ThoughtLevels: validation.ThoughtLevels,
		}
		aiProviderList = append(aiProviderList, info)
	}
	customAIProviders, customErr := h.aiProviderCatalog.Custom(ctx)
	if customErr != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.list.custom", customErr)
		return
	}
	checker := aiproviderinstall.Checker{}
	for _, aiProvider := range customAIProviders {
		if aiProvider.Lifecycle != model.AIProviderLifecycleActive {
			continue
		}
		binding, bindErr := catalog.BindingForCustom(aiProvider, aiProvider.CurrentRevision)
		if bindErr != nil {
			logger.Errorf(ctx, "[AI Provider.list] resolve custom AI Provider binding failed: aiProviderId=%s err=%v", aiProvider.AIProviderID, bindErr)
			continue
		}
		installed := checker.Check(aiproviderinstall.Definition{
			Bin:        binding.Definition.Bin,
			ACPProgram: binding.Definition.ACPProgram,
		})
		if !installed.Installed {
			continue
		}
		envVersion := h.settingsService.GetACPEnvVersion(aiProvider.AIProviderID)
		validation, matched := probe.CachedAIProviderValidation(aiProvider.AIProviderID, binding.Revision, envVersion)
		availability := "pending_validation"
		available := false
		if matched {
			if validation.Refreshing && validation.RefreshedAt == 0 {
				availability = "validating"
			} else if validation.Success {
				availability = "available"
				available = true
			} else {
				availability = validation.Availability()
			}
		}
		if !matched {
			h.validateBindingAsyncWithExecution(ctx, binding, envVersion)
		}
		capabilities := []string{"acp"}
		if aiProvider.SupportsHeadlessPrint {
			capabilities = append(capabilities, "headless_print")
		}
		aiProviderList = append(aiProviderList, model.AIProviderInfo{
			AIProviderID:  aiProvider.AIProviderID,
			Revision:      binding.Revision,
			Type:          aiProvider.AIProviderID,
			EnvKey:        aiProvider.AIProviderID,
			DisplayName:   aiProvider.DisplayName,
			IconURL:       IconCacheURL(aiProvider.IconURL),
			Availability:  availability,
			Available:     available,
			Refreshing:    validation.Refreshing,
			Error:         validation.Error,
			Capabilities:  capabilities,
			Models:        validation.Models,
			Modes:         validation.Modes,
			ThoughtLevels: validation.ThoughtLevels,
		})
	}

	workdir, err := defaultBrowseRoot()
	if err != nil {
		// LOCAL_MEMORY is required at boot, so allowedRoots() normally
		// seeds a usable directory; if we still end up here, log loudly
		// — an empty Workdir in the response silently blanks the
		// DirPicker and is otherwise hard to trace back.
		logger.Warnf(ctx, "[AI Provider.list] defaultBrowseRoot failed (workdir will be empty in response): %v", err)
	}
	principal, isAuthenticated := CurrentPrincipal(c)
	// The public share route has no login principal but still needs the saved
	// AI Provider metadata to render history. It is always read-only, so JobEnable
	// stays false. Private callers receive execution capability from RBAC.
	jobEnable := isAuthenticated && h.authService.HasPermission(principal, auth.PermissionJobExecute)
	c.JSON(http.StatusOK, model.AIProviderListResponse{
		Code:           0,
		AIProviderList: aiProviderList,
		Workdir:        workdir,
		JobEnable:      jobEnable,
	})
}

func (h *Handler) refreshCustomAIProviderValidations(ctx context.Context) {
	customAIProviders, err := h.aiProviderCatalog.Custom(ctx)
	if err != nil {
		logger.Errorf(ctx, "[AI Provider.list] load custom AI Providers for refresh failed: %v", err)
		return
	}
	checker := aiproviderinstall.Checker{}
	for _, aiProvider := range customAIProviders {
		if aiProvider.Lifecycle != model.AIProviderLifecycleActive {
			continue
		}
		binding, err := catalog.BindingForCustom(aiProvider, aiProvider.CurrentRevision)
		if err != nil {
			logger.Errorf(ctx, "[AI Provider.list] resolve custom AI Provider for refresh failed: aiProviderId=%s err=%v", aiProvider.AIProviderID, err)
			continue
		}
		if installed := checker.Check(aiproviderinstall.Definition{
			Bin:        binding.Definition.Bin,
			ACPProgram: binding.Definition.ACPProgram,
		}); !installed.Installed {
			continue
		}
		h.validateBindingAsyncWithExecution(
			ctx,
			binding,
			h.settingsService.GetACPEnvVersion(aiProvider.AIProviderID),
		)
	}
}

func (h *Handler) validateBindingAsyncWithExecution(
	ctx context.Context,
	binding model.AIProviderRuntimeBinding,
	envVersion int64,
) bool {
	release, acquired := h.aiProviderExecutions.acquireExecution(binding.AIProviderID)
	if !acquired {
		return false
	}
	h.acpProbeCache.ValidateBindingAsync(ctx, binding, envVersion, release)
	return true
}
