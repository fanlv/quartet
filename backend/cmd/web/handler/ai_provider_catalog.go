package handler

import (
	"context"
	"fmt"
	"net/http"

	"github.com/cloudwego/hertz/pkg/app"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

// AIProviderCatalog returns the complete management directory: ordered built-ins
// followed by persisted custom entries.
func (h *Handler) AIProviderCatalog(ctx context.Context, c *app.RequestContext) {
	aiProviders, err := h.aiProviderCatalog.ListItems(ctx)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.catalog", err)
		return
	}
	checker := aiproviderinstall.Checker{}
	for index := range aiProviders {
		item := &aiProviders[index]
		status := checker.Check(aiproviderinstall.Definition{
			Bin:        item.Definition.Bin,
			ACPProgram: item.Definition.ACPProgram,
		})
		item.Installed = status.Installed
		revision := item.CurrentRevision
		if item.Source == model.AIProviderCatalogSourceBuiltin {
			if builtin, ok := catalog.FindBuiltinByID(item.AIProviderID); ok {
				revision = catalog.BindingForBuiltin(builtin).Revision
			}
		}
		item.CurrentRevision = revision
		validation, matched := probe.CachedAIProviderValidation(
			item.AIProviderID,
			revision,
			h.settingsService.GetACPEnvVersion(item.AIProviderID),
		)
		if status.Installed && validation.RefreshedAt > 0 {
			if validation.Success {
				item.LastValidationStatus = "available"
			} else {
				item.LastValidationStatus = validation.Availability()
				item.LastValidationError = validation.Error
			}
			item.LastValidationAt = validation.RefreshedAt
		}
		switch {
		case item.Deprecated:
			item.Availability = "deprecated"
		case item.Lifecycle == model.AIProviderLifecycleDeleting:
			item.Availability = "deleting"
		case item.Lifecycle == model.AIProviderLifecycleDeleted:
			item.Availability = "deleted"
		case !status.Installed:
			item.Availability = "not_installed"
			// A missing executable is the ordinary not-installed state shown by
			// AI Provider management, not a validation failure. Preserve diagnostics
			// for malformed paths and other actionable installation problems.
			if !status.MissingExecutables {
				item.AvailabilityError = status.Error
			}
		default:
			switch {
			case !matched:
				item.Availability = "pending_validation"
			case validation.Refreshing && validation.RefreshedAt == 0:
				item.Availability = "validating"
			case validation.Success:
				item.Availability = "available"
			default:
				item.Availability = validation.Availability()
				item.AvailabilityError = validation.Error
			}
			item.Refreshing = validation.Refreshing
		}
	}
	c.JSON(http.StatusOK, model.AIProviderCatalogResponse{
		Code:        0,
		AIProviders: aiProviders,
	})
}

func (h *Handler) DeletedAIProviderCatalog(ctx context.Context, c *app.RequestContext) {
	aiProviders, err := h.aiProviderCatalog.DeletedItems(ctx)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.catalog.deleted", err)
		return
	}
	c.JSON(http.StatusOK, model.AIProviderCatalogResponse{Code: 0, AIProviders: aiProviders})
}

func (h *Handler) AIProviderCatalogDetail(ctx context.Context, c *app.RequestContext) {
	aiProviderID := c.Param("aiProviderId")
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	entry, found, err := h.aiProviderCatalog.Find(ctx, aiProviderID)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.catalog.detail", err)
		return
	}
	if !found {
		httputil.NotFound(c, "AIProviderID "+aiProviderID+" does not exist")
		return
	}
	item, err := h.catalogItemByIDIncludingDeleted(ctx, aiProviderID)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.catalog.detail-item", err)
		return
	}
	var revisions []model.AIProviderRuntimeRevision
	switch entry.Source {
	case model.AIProviderCatalogSourceBuiltin:
		if entry.Builtin != nil {
			revisions, err = h.aiProviderCatalog.BuiltinRevisions(ctx, entry.Builtin.AIProviderID)
			if err != nil {
				httputil.InternalErrorLog(ctx, c, "aiProvider.catalog.detail-built-in-revisions", err)
				return
			}
		}
	case model.AIProviderCatalogSourceCustom:
		if entry.Custom != nil {
			revisions = append([]model.AIProviderRuntimeRevision(nil), entry.Custom.Revisions...)
		}
	}
	c.JSON(http.StatusOK, model.AIProviderCatalogDetailResponse{
		Code:       0,
		AIProvider: item,
		Revisions:  revisions,
	})
}

func (h *Handler) catalogItemByIDIncludingDeleted(ctx context.Context, aiProviderID string) (model.AIProviderCatalogItem, error) {
	items, err := h.aiProviderCatalog.ListItems(ctx)
	if err != nil {
		return model.AIProviderCatalogItem{}, err
	}
	deleted, err := h.aiProviderCatalog.DeletedItems(ctx)
	if err != nil {
		return model.AIProviderCatalogItem{}, err
	}
	items = append(items, deleted...)
	for _, item := range items {
		if item.AIProviderID == aiProviderID {
			return item, nil
		}
	}
	return model.AIProviderCatalogItem{}, fmt.Errorf("AIProviderID %q is missing from the management projection", aiProviderID)
}
