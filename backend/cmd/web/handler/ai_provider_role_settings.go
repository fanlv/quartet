package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

type saveAIProviderEnvRequest struct {
	Entries []model.ACPEnvVarEntry `json:"entries"`
}

type saveAIProviderPrefsRequest struct {
	Prefs model.AIProviderPrefs `json:"prefs"`
}

func (h *Handler) GetTitleGenerationAIProvider(ctx context.Context, c *app.RequestContext) {
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"code":   0,
		"config": settings.TitleGenerationAIProvider,
	})
}

func (h *Handler) SaveTitleGenerationAIProvider(ctx context.Context, c *app.RequestContext) {
	var req model.AIProviderRoleConfig
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, req.AIProviderID)
	if !ok {
		return
	}
	defer release()
	if err := h.settingsService.SaveTitleGenerationAIProvider(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}

func (h *Handler) GetGroupReplyAIProvider(ctx context.Context, c *app.RequestContext) {
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"code":   0,
		"config": settings.GroupReplyAIProvider,
	})
}

func (h *Handler) SaveGroupReplyAIProvider(ctx context.Context, c *app.RequestContext) {
	var req model.AIProviderRoleConfig
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, req.AIProviderID)
	if !ok {
		return
	}
	defer release()
	if err := h.settingsService.SaveGroupReplyAIProvider(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}

func (h *Handler) GetIMSessionAIProvider(ctx context.Context, c *app.RequestContext) {
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		httputil.InternalError(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{
		"code":   0,
		"config": settings.IMSessionAIProvider,
	})
}

func (h *Handler) SaveIMSessionAIProvider(ctx context.Context, c *app.RequestContext) {
	var req model.IMSessionAIProviderConfig
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, req.AIProviderID)
	if !ok {
		return
	}
	defer release()
	if err := h.settingsService.SaveIMSessionAIProvider(&req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}

func (h *Handler) SaveAIProviderEnvVars(ctx context.Context, c *app.RequestContext) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	var req saveAIProviderEnvRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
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
	version, changed, err := h.settingsService.SaveACPEnvVars(aiProviderID, req.Entries)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	h.writeAIProviderEnvSaveResult(ctx, c, aiProviderID, version, changed)
}

func (h *Handler) writeAIProviderEnvSaveResult(ctx context.Context, c *app.RequestContext, aiProviderID string, version int64, changed bool) {
	if changed {
		h.acpAIProviderService.DeleteByAIProviderIdentifiers(probe.ACPAIProviderEnvLookupKeys(aiProviderID))
		response := map[string]any{"code": 0, "version": version, "changed": true}
		if err := h.acpProbeCache.InvalidateAIProviderAndPersist(ctx, aiProviderID); err != nil {
			response["warning"] = fmt.Sprintf(
				"environment was saved, but persisting the invalidated ACP validation cache failed: %v",
				err,
			)
		}
		if binding, found, resolveErr := h.aiProviderCatalog.ResolveBinding(ctx, aiProviderID, ""); resolveErr != nil {
			appendAIProviderSettingWarning(response, fmt.Sprintf(
				"environment was saved, but resolving the current AI Provider binding for asynchronous validation failed: %v",
				resolveErr,
			))
		} else if found {
			if !h.validateBindingAsyncWithExecution(ctx, binding, version) {
				appendAIProviderSettingWarning(response, fmt.Sprintf(
					"environment was saved, but AIProviderID %q entered deletion before asynchronous validation could start",
					aiProviderID,
				))
			}
		} else {
			appendAIProviderSettingWarning(response, fmt.Sprintf(
				"environment was saved, but AIProviderID %q has no current runtime binding to validate",
				aiProviderID,
			))
		}
		c.JSON(http.StatusOK, response)
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0, "version": version, "changed": false})
}

func appendAIProviderSettingWarning(response map[string]any, warning string) {
	if warning == "" {
		return
	}
	if previous, ok := response["warning"].(string); ok && previous != "" {
		response["warning"] = previous + "\n" + warning
		return
	}
	response["warning"] = warning
}

func (h *Handler) SaveAIProviderPrefs(ctx context.Context, c *app.RequestContext) {
	aiProviderID := c.Param("aiProviderId")
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	var req saveAIProviderPrefsRequest
	if err := c.BindJSON(&req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return
	}
	release, ok := h.acquireAIProviderSettingWrite(c, aiProviderID)
	if !ok {
		return
	}
	defer release()
	if err := h.settingsService.SaveAIProviderPrefs(aiProviderID, req.Prefs); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	c.JSON(http.StatusOK, map[string]any{"code": 0})
}

func (h *Handler) acquireAIProviderSettingWrite(c *app.RequestContext, aiProviderID string) (func(), bool) {
	if aiProviderID == "" {
		return func() {}, true
	}
	release, ok := h.aiProviderExecutions.acquireManagement(aiProviderID)
	if !ok {
		httputil.Conflict(c, "AIProviderID "+aiProviderID+" is deleting or updating credentials/configuration; settings update was rejected")
		return nil, false
	}
	return release, true
}
