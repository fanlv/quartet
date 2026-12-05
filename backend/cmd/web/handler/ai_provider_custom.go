package handler

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/cloudwego/hertz/pkg/app"
	pkgacp "github.com/fanlv/quartet/backend/pkg/acp"
	"github.com/fanlv/quartet/backend/pkg/httputil"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/types/model"
)

type customAIProviderManagementReservation struct {
	Operation    string
	AIProviderID string
}

type customAIProviderManagementCoordinator struct {
	mu          sync.Mutex
	definitions map[string]customAIProviderManagementReservation
	aiProviders map[string]string
}

var customAIProviderManagement = customAIProviderManagementCoordinator{
	definitions: make(map[string]customAIProviderManagementReservation),
	aiProviders: make(map[string]string),
}

func (m *customAIProviderManagementCoordinator) reserve(
	operation string,
	aiProviderID string,
	definition *model.AIProviderRuntimeDefinition,
) (func(), error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if aiProviderID != "" {
		if owner, exists := m.aiProviders[aiProviderID]; exists {
			return nil, fmt.Errorf(
				"AIProviderID %q is already being managed by operation %q",
				aiProviderID,
				owner,
			)
		}
	}
	definitionKey := ""
	if definition != nil {
		definitionKey = catalog.DefinitionReservationKey(*definition)
		if owner, exists := m.definitions[definitionKey]; exists {
			return nil, fmt.Errorf(
				"runtime definition is already reserved by operation %q for AIProviderID %q",
				owner.Operation,
				owner.AIProviderID,
			)
		}
	}
	if aiProviderID != "" {
		m.aiProviders[aiProviderID] = operation
	}
	if definitionKey != "" {
		m.definitions[definitionKey] = customAIProviderManagementReservation{
			Operation:    operation,
			AIProviderID: aiProviderID,
		}
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			m.mu.Lock()
			if aiProviderID != "" {
				delete(m.aiProviders, aiProviderID)
			}
			if definitionKey != "" {
				delete(m.definitions, definitionKey)
			}
			m.mu.Unlock()
		})
	}, nil
}

func (h *Handler) CreateCustomAIProvider(ctx context.Context, c *app.RequestContext) {
	var req model.CustomAIProviderUpsertRequest
	if !bindCustomAIProviderRequest(c, &req) {
		return
	}
	if err := validateCustomAIProviderRequest(req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	releaseReservation, err := customAIProviderManagement.reserve("create", "", &req.Definition)
	if err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	defer releaseReservation()
	currentAIProviders, err := h.aiProviderCatalog.Custom(ctx)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.load-before-create", err)
		return
	}
	if conflict := findDefinitionConflict(currentAIProviders, req.Definition, ""); conflict.AIProviderID != "" {
		if conflict.Lifecycle == model.AIProviderLifecycleDeleted {
			httputil.Conflict(c, fmt.Sprintf(
				"runtime definition matches deleted AIProviderID %q (%s); restore that record instead of creating a new identity",
				conflict.AIProviderID,
				conflict.DisplayName,
			))
		} else {
			httputil.Conflict(c, fmt.Sprintf(
				"runtime definition is already owned by AIProviderID %q (%s)",
				conflict.AIProviderID,
				conflict.DisplayName,
			))
		}
		return
	}
	revision := catalog.RevisionForDefinition(req.Definition)
	candidateID, err := newCustomAIProviderID()
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.candidate-id", err)
		return
	}
	candidateBinding := model.AIProviderRuntimeBinding{
		AIProviderID: "candidate-" + candidateID,
		Revision:     revision,
		RuntimeKey:   catalog.RuntimeKey("candidate-"+candidateID, revision),
		Definition:   req.Definition,
	}
	if err := validateCustomRuntime(candidateBinding); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}

	envVersion := int64(1)
	validation, err := probe.ValidateBindingCandidate(ctx, candidateBinding, envVersion, toACPEnv(req.Environment))
	if err != nil && !validation.AuthenticationRequired {
		httputil.BadRequest(c, fmt.Sprintf(
			"validate custom AI Provider candidate failed: revision=%q: %v",
			revision,
			err,
		))
		return
	}
	aiProviderID, err := newCustomAIProviderID()
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.create-id", err)
		return
	}
	binding := model.AIProviderRuntimeBinding{
		AIProviderID: aiProviderID,
		Revision:     revision,
		RuntimeKey:   catalog.RuntimeKey(aiProviderID, revision),
		Definition:   req.Definition,
	}
	validation.AIProviderID = aiProviderID
	validation.RuntimeKey = binding.RuntimeKey
	envVersion, err = h.settingsService.StageACPEnvVars(aiProviderID, toSettingsEnv(req.Environment))
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.stage-env", err)
		return
	}
	validation.EnvVersion = envVersion

	created := model.CustomAIProvider{
		AIProviderID:          aiProviderID,
		DisplayName:           strings.TrimSpace(req.DisplayName),
		IconURL:               strings.TrimSpace(req.IconURL),
		SupportsHeadlessPrint: req.SupportsHeadlessPrint,
		Lifecycle:             model.AIProviderLifecycleActive,
		CurrentRevision:       revision,
		Revisions: []model.AIProviderRuntimeRevision{{
			Revision:   revision,
			Definition: req.Definition,
		}},
	}
	if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(current []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		if conflict := findDefinitionOwner(current, req.Definition, ""); conflict != "" {
			return nil, fmt.Errorf("runtime definition is already owned by AIProviderID %q", conflict)
		}
		return append(current, created), nil
	}); err != nil {
		if rollbackErr := h.settingsService.RestoreACPEnvState(aiProviderID, envVersion, nil, 0); rollbackErr != nil {
			err = fmt.Errorf("%w; environment rollback failed: %v", err, rollbackErr)
		}
		h.acpProbeCache.InvalidateAIProvider(aiProviderID)
		httputil.Conflict(c, err.Error())
		return
	}
	if err := registerAIProviderRuntimeBinding(binding); err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.register-runtime", err)
		return
	}
	probe.StoreValidation(validation)
	cacheWarning := ""
	if err := h.acpProbeCache.PersistNow(ctx); err != nil {
		cacheWarning = fmt.Sprintf(
			"custom AI Provider was created, but persisting its ACP validation cache failed: %v",
			err,
		)
	}
	item, err := h.catalogItemByID(ctx, aiProviderID)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.create-response", err)
		return
	}
	c.JSON(http.StatusOK, model.CustomAIProviderResponse{
		Code:       0,
		AIProvider: item,
		Warning:    cacheWarning,
	})
}

func (h *Handler) UpdateCustomAIProvider(ctx context.Context, c *app.RequestContext) {
	h.upsertExistingCustomAIProvider(ctx, c, false)
}

func (h *Handler) RestoreCustomAIProvider(ctx context.Context, c *app.RequestContext) {
	h.upsertExistingCustomAIProvider(ctx, c, true)
}

func (h *Handler) upsertExistingCustomAIProvider(ctx context.Context, c *app.RequestContext, restore bool) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	var req model.CustomAIProviderUpsertRequest
	if aiProviderID == "" || !bindCustomAIProviderRequest(c, &req) {
		if aiProviderID == "" {
			httputil.BadRequest(c, "aiProviderId is required")
		}
		return
	}
	if err := validateCustomAIProviderRequest(req); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	operation := "update"
	if restore {
		operation = "restore"
	}
	releaseReservation, err := customAIProviderManagement.reserve(operation, aiProviderID, &req.Definition)
	if err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	defer releaseReservation()
	current, err := h.customAIProviderByID(ctx, aiProviderID)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if restore && current.Lifecycle != model.AIProviderLifecycleDeleted {
		httputil.Conflict(c, fmt.Sprintf("AIProviderID %q lifecycle is %q, want deleted", aiProviderID, current.Lifecycle))
		return
	}
	if !restore && current.Lifecycle != model.AIProviderLifecycleActive {
		httputil.Conflict(c, fmt.Sprintf("AIProviderID %q lifecycle is %q, want active", aiProviderID, current.Lifecycle))
		return
	}
	allAIProviders, err := h.aiProviderCatalog.Custom(ctx)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.load-before-update", err)
		return
	}
	if conflict := findDefinitionOwner(allAIProviders, req.Definition, aiProviderID); conflict != "" {
		httputil.Conflict(c, fmt.Sprintf("runtime definition is already owned by AIProviderID %q", conflict))
		return
	}
	revision := catalog.RevisionForDefinition(req.Definition)
	binding := model.AIProviderRuntimeBinding{
		AIProviderID: aiProviderID,
		Revision:     revision,
		RuntimeKey:   catalog.RuntimeKey(aiProviderID, revision),
		Definition:   req.Definition,
	}
	if err := validateCustomRuntime(binding); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	envVersion := h.settingsService.GetACPEnvVersion(aiProviderID)
	var validationEnv []pkgacp.EnvVar
	if restore {
		validationEnv = toACPEnv(req.Environment)
	} else {
		if len(req.Environment) > 0 {
			httputil.BadRequest(c, "environment can only be supplied when restoring a deleted AI Provider; edit environment variables through the dedicated ACP settings page")
			return
		}
		if _, settingsErr := h.settingsService.GetSettings(); settingsErr != nil {
			httputil.InternalErrorLog(ctx, c, "aiProvider.custom.read-env-before-edit", settingsErr)
			return
		}
	}
	proposedEnvVersion := envVersion
	if restore {
		proposedEnvVersion++
	}
	validation, err := probe.ValidateBindingCandidate(ctx, binding, proposedEnvVersion, validationEnv)
	if err != nil && !validation.AuthenticationRequired {
		httputil.BadRequest(c, fmt.Sprintf(
			"validate custom AI Provider failed: AIProviderID=%q revision=%q: %v",
			aiProviderID,
			revision,
			err,
		))
		return
	}
	previousEnvVersion := int64(0)
	var previousEnv []model.ACPEnvVarEntry
	stagedEnvVersion := int64(0)
	if restore {
		settingsBefore, settingsErr := h.settingsService.GetSettings()
		if settingsErr != nil {
			httputil.InternalErrorLog(ctx, c, "aiProvider.custom.read-env-before-restore", settingsErr)
			return
		}
		previousEnv = append([]model.ACPEnvVarEntry(nil), settingsBefore.ACPEnvVars[aiProviderID]...)
		previousEnvVersion = settingsBefore.ACPEnvVersions[aiProviderID]
		envVersion, err = h.settingsService.StageACPEnvVars(aiProviderID, toSettingsEnv(req.Environment))
		if err != nil {
			httputil.InternalErrorLog(ctx, c, "aiProvider.custom.stage-env", err)
			return
		}
		stagedEnvVersion = envVersion
		if envVersion != proposedEnvVersion {
			validation, err = probe.ValidateBindingCandidate(ctx, binding, envVersion, nil)
			if err != nil && !validation.AuthenticationRequired {
				if rollbackErr := h.settingsService.RestoreACPEnvState(
					aiProviderID,
					stagedEnvVersion,
					previousEnv,
					previousEnvVersion,
				); rollbackErr != nil {
					err = fmt.Errorf("%w; environment rollback failed: %v", err, rollbackErr)
				}
				httputil.BadRequest(c, fmt.Sprintf(
					"revalidate custom AI Provider after environment commit failed: AIProviderID=%q revision=%q: %v",
					aiProviderID,
					revision,
					err,
				))
				return
			}
		}
	}
	if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		if conflict := findDefinitionOwner(aiProviders, req.Definition, aiProviderID); conflict != "" {
			return nil, fmt.Errorf("runtime definition is already owned by AIProviderID %q", conflict)
		}
		for index := range aiProviders {
			if aiProviders[index].AIProviderID != aiProviderID {
				continue
			}
			aiProviders[index].DisplayName = strings.TrimSpace(req.DisplayName)
			aiProviders[index].IconURL = strings.TrimSpace(req.IconURL)
			aiProviders[index].SupportsHeadlessPrint = req.SupportsHeadlessPrint
			aiProviders[index].Lifecycle = model.AIProviderLifecycleActive
			aiProviders[index].DeleteCleanupStarted = false
			aiProviders[index].DeleteError = ""
			aiProviders[index].CurrentRevision = revision
			if !hasRevision(aiProviders[index], revision) {
				aiProviders[index].Revisions = append(aiProviders[index].Revisions, model.AIProviderRuntimeRevision{
					Revision:   revision,
					Definition: req.Definition,
				})
			}
			return aiProviders, nil
		}
		return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	}); err != nil {
		if stagedEnvVersion > 0 {
			if rollbackErr := h.settingsService.RestoreACPEnvState(
				aiProviderID,
				stagedEnvVersion,
				previousEnv,
				previousEnvVersion,
			); rollbackErr != nil {
				err = fmt.Errorf("%w; environment rollback failed: %v", err, rollbackErr)
			}
		}
		httputil.Conflict(c, err.Error())
		return
	}
	if err := registerAIProviderRuntimeBinding(binding); err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.register-runtime", err)
		return
	}
	probe.StoreValidation(validation)
	h.aiProviderExecutions.allow(aiProviderID)
	cacheWarning := ""
	if err := h.acpProbeCache.PersistNow(ctx); err != nil {
		cacheWarning = fmt.Sprintf(
			"custom AI Provider was updated, but persisting its ACP validation cache failed: %v",
			err,
		)
	}
	item, err := h.catalogItemByID(ctx, aiProviderID)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.update-response", err)
		return
	}
	c.JSON(http.StatusOK, model.CustomAIProviderResponse{
		Code:       0,
		AIProvider: item,
		Warning:    cacheWarning,
	})
}

func (h *Handler) RevalidateAIProvider(ctx context.Context, c *app.RequestContext) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	var req model.AIProviderRevalidateRequest
	if len(c.Request.Body()) > 0 {
		if err := c.BindJSON(&req); err != nil {
			httputil.BadRequest(c, "invalid request: "+err.Error())
			return
		}
	}
	entry, found, err := h.aiProviderCatalog.Find(ctx, aiProviderID)
	if err != nil || !found {
		if err == nil {
			err = fmt.Errorf("AIProviderID %q does not exist", aiProviderID)
		}
		httputil.BadRequest(c, err.Error())
		return
	}
	if entry.Source == model.AIProviderCatalogSourceBuiltin && entry.Builtin != nil && entry.Builtin.Deprecated {
		httputil.BadRequest(c, fmt.Sprintf("AIProviderID %q is deprecated", aiProviderID))
		return
	}
	if entry.Source == model.AIProviderCatalogSourceCustom &&
		(entry.Custom == nil || entry.Custom.Lifecycle != model.AIProviderLifecycleActive) {
		httputil.BadRequest(c, fmt.Sprintf("AIProviderID %q is not active", aiProviderID))
		return
	}
	binding, found, err := h.aiProviderCatalog.ResolveBinding(ctx, aiProviderID, req.Revision)
	if err != nil || !found {
		if err == nil {
			err = fmt.Errorf("AIProviderID %q revision %q does not exist", aiProviderID, req.Revision)
		}
		httputil.BadRequest(c, err.Error())
		return
	}
	if err := validateInstalled(binding.Definition); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	releaseExecution, acquired := h.aiProviderExecutions.acquireExecution(aiProviderID)
	if !acquired {
		httputil.Conflict(c, fmt.Sprintf(
			"AIProviderID %q revision %q cannot be revalidated: AI Provider deletion is in progress",
			aiProviderID,
			binding.Revision,
		))
		return
	}
	defer releaseExecution()
	result, validateErr := probe.ValidateBinding(
		ctx,
		binding,
		h.settingsService.GetACPEnvVersion(aiProviderID),
		nil,
	)
	persistErr := h.acpProbeCache.PersistNow(ctx)
	if validateErr != nil && !result.AuthenticationRequired {
		if persistErr != nil {
			validateErr = fmt.Errorf("%w; persist ACP validation result failed: %v", validateErr, persistErr)
		}
		httputil.BadRequest(c, fmt.Sprintf(
			"validate AI Provider failed: AIProviderID=%q revision=%q: %v",
			aiProviderID,
			binding.Revision,
			validateErr,
		))
		return
	}
	response := map[string]any{"code": 0, "validation": result}
	if persistErr != nil {
		response["warning"] = fmt.Sprintf(
			"AI Provider validation succeeded, but persisting the result failed: %v",
			persistErr,
		)
		if result.AuthenticationRequired {
			response["warning"] = fmt.Sprintf("AI Provider requires authentication; persisting the validation result failed: %v", persistErr)
		}
	}
	c.JSON(http.StatusOK, response)
}

func (h *Handler) CustomAIProviderDeleteImpact(ctx context.Context, c *app.RequestContext) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	if _, err := h.customAIProviderByID(ctx, aiProviderID); err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	impact, err := h.aiProviderDeleteImpact(ctx, aiProviderID)
	if err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.delete-impact", err)
		return
	}
	c.JSON(http.StatusOK, model.AIProviderDeleteImpactResponse{Code: 0, Impact: impact})
}

func (h *Handler) DeleteCustomAIProvider(ctx context.Context, c *app.RequestContext) {
	aiProviderID := strings.TrimSpace(c.Param("aiProviderId"))
	if aiProviderID == "" {
		httputil.BadRequest(c, "aiProviderId is required")
		return
	}
	var req model.AIProviderDeleteRequest
	if len(c.Request.Body()) > 0 {
		if err := c.BindJSON(&req); err != nil {
			httputil.BadRequest(c, "invalid request: "+err.Error())
			return
		}
	}
	releaseReservation, err := customAIProviderManagement.reserve("delete", aiProviderID, nil)
	if err != nil {
		httputil.Conflict(c, err.Error())
		return
	}
	defer releaseReservation()
	endDelete, acquired := h.aiProviderExecutions.beginDelete(aiProviderID)
	if !acquired {
		httputil.Conflict(c, fmt.Sprintf("delete AIProviderID %q is already in progress", aiProviderID))
		return
	}
	keepBlocked := false
	defer func() { endDelete(keepBlocked) }()

	aiProvider, err := h.customAIProviderByID(ctx, aiProviderID)
	if err != nil {
		httputil.BadRequest(c, err.Error())
		return
	}
	if aiProvider.DeleteCleanupStarted {
		// A retry after destructive cleanup began must remain blocked even if a
		// later preflight read fails. Restoring active here would publish a
		// partially cleaned AI Provider.
		keepBlocked = true
	}
	if aiProvider.Lifecycle == model.AIProviderLifecycleDeleted {
		keepBlocked = true
		impact, _ := h.aiProviderDeleteImpact(ctx, aiProviderID)
		c.JSON(http.StatusOK, model.AIProviderDeleteResponse{
			Code: 0,
			Result: model.AIProviderDeleteResult{
				Status: "deleted",
				Impact: impact,
			},
		})
		return
	}
	impact, impactErr := h.aiProviderDeleteImpact(ctx, aiProviderID)
	if impactErr != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.delete-impact-before-delete", impactErr)
		return
	}
	if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for index := range aiProviders {
			if aiProviders[index].AIProviderID == aiProviderID {
				aiProviders[index].Lifecycle = model.AIProviderLifecycleDeleting
				return aiProviders, nil
			}
		}
		return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	}); err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.mark-deleting", err)
		return
	}
	blocking, blockingErr := h.blockingJobsForAIProvider(ctx, aiProviderID)
	if blockingErr != nil {
		if !aiProvider.DeleteCleanupStarted {
			restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID)
			if restoreErr != nil {
				blockingErr = fmt.Errorf(
					"%w; restore AI Provider lifecycle to active failed: %v",
					blockingErr,
					restoreErr,
				)
			}
		}
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.scan-blocking-jobs", blockingErr)
		return
	}
	var stopResults []model.AIProviderDeleteStopResult
	if len(blocking) > 0 && req.Force {
		results, stopErrors := h.stopJobsForAIProviderDeletion(ctx, blocking)
		stopResults = append(stopResults, results...)
		if len(stopErrors) > 0 {
			if !aiProvider.DeleteCleanupStarted {
				if restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID); restoreErr != nil {
					stopErrors = append(stopErrors, "restore active failed: "+restoreErr.Error())
				}
			}
			httputil.Conflict(c, fmt.Sprintf(
				"force delete AIProviderID %q failed while stopping blocking jobs:\n%s\nall stop results:\n%s",
				aiProviderID,
				strings.Join(stopErrors, "\n"),
				strings.Join(formatAIProviderDeleteStopResults(stopResults), "\n"),
			))
			return
		}
		blocking, blockingErr = h.blockingJobsForAIProvider(ctx, aiProviderID)
		if blockingErr != nil {
			if !aiProvider.DeleteCleanupStarted {
				restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID)
				if restoreErr != nil {
					blockingErr = fmt.Errorf(
						"%w; restore AI Provider lifecycle to active failed: %v",
						blockingErr,
						restoreErr,
					)
				}
			}
			httputil.InternalErrorLog(ctx, c, "aiProvider.custom.rescan-blocking-jobs-after-stop", blockingErr)
			return
		}
	}
	if len(blocking) > 0 {
		if !aiProvider.DeleteCleanupStarted {
			if err := h.restoreCustomAIProviderActive(ctx, aiProviderID); err != nil {
				httputil.InternalErrorLog(ctx, c, "aiProvider.custom.restore-active", err)
				return
			}
		}
		httputil.Conflict(c, fmt.Sprintf(
			"delete AIProviderID %q is blocked by non-terminal jobs: %s",
			aiProviderID,
			strings.Join(blocking, ", "),
		))
		return
	}
	if h.aiProviderAuthentication != nil {
		if err := h.aiProviderAuthentication.CancelAIProvider(ctx, aiProviderID); err != nil {
			httputil.Conflict(c, err.Error())
			return
		}
	}
	h.aiProviderExecutions.waitForExecutions(aiProviderID)
	// A GraphRun snapshot holds an AI Provider execution lease until the run is
	// durably bound to its Job. Re-scan after all leases drain so a Graph/Schedule
	// that started between the first blocking scan and beginDelete cannot escape
	// the deletion check.
	blocking, blockingErr = h.blockingJobsForAIProvider(ctx, aiProviderID)
	if blockingErr != nil {
		if !aiProvider.DeleteCleanupStarted {
			restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID)
			if restoreErr != nil {
				blockingErr = fmt.Errorf(
					"%w; restore AI Provider lifecycle to active failed: %v",
					blockingErr,
					restoreErr,
				)
			}
		}
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.rescan-blocking-jobs-after-lease", blockingErr)
		return
	}
	if len(blocking) > 0 && req.Force {
		results, stopErrors := h.stopJobsForAIProviderDeletion(ctx, blocking)
		stopResults = append(stopResults, results...)
		if len(stopErrors) > 0 {
			if !aiProvider.DeleteCleanupStarted {
				if restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID); restoreErr != nil {
					stopErrors = append(stopErrors, "restore active failed: "+restoreErr.Error())
				}
			}
			httputil.Conflict(c, fmt.Sprintf(
				"force delete AIProviderID %q failed while stopping jobs bound during execution-lease drain:\n%s\nall stop results:\n%s",
				aiProviderID,
				strings.Join(stopErrors, "\n"),
				strings.Join(formatAIProviderDeleteStopResults(stopResults), "\n"),
			))
			return
		}
		blocking, blockingErr = h.blockingJobsForAIProvider(ctx, aiProviderID)
		if blockingErr != nil {
			if !aiProvider.DeleteCleanupStarted {
				restoreErr := h.restoreCustomAIProviderActive(ctx, aiProviderID)
				if restoreErr != nil {
					blockingErr = fmt.Errorf(
						"%w; restore AI Provider lifecycle to active failed: %v",
						blockingErr,
						restoreErr,
					)
				}
			}
			httputil.InternalErrorLog(ctx, c, "aiProvider.custom.rescan-blocking-jobs-after-forced-stop", blockingErr)
			return
		}
	}
	if len(blocking) > 0 {
		if !aiProvider.DeleteCleanupStarted {
			if err := h.restoreCustomAIProviderActive(ctx, aiProviderID); err != nil {
				httputil.InternalErrorLog(ctx, c, "aiProvider.custom.restore-active-after-lease", err)
				return
			}
		}
		httputil.Conflict(c, fmt.Sprintf(
			"delete AIProviderID %q is blocked by jobs created while execution leases were draining: %s",
			aiProviderID,
			strings.Join(blocking, ", "),
		))
		return
	}
	if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for index := range aiProviders {
			if aiProviders[index].AIProviderID == aiProviderID {
				aiProviders[index].DeleteCleanupStarted = true
				aiProviders[index].DeleteError = ""
				return aiProviders, nil
			}
		}
		return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	}); err != nil {
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.mark-cleanup-started", err)
		return
	}
	keepBlocked = true
	if err := h.settingsService.ClearAIProviderSettings(aiProviderID); err != nil {
		h.recordAIProviderDeleteError(ctx, aiProviderID, err)
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.clear-settings", err)
		return
	}
	if err := h.workspaceService.ClearAIProviderDefaults(aiProviderID); err != nil {
		h.recordAIProviderDeleteError(ctx, aiProviderID, err)
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.clear-workspace-defaults", err)
		return
	}
	if err := h.acpProbeCache.InvalidateAIProviderAndPersist(ctx, aiProviderID); err != nil {
		h.recordAIProviderDeleteError(ctx, aiProviderID, err)
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.persist-cleared-cache", err)
		return
	}
	h.acpAIProviderService.DeleteByAIProviderIdentifiers(probe.ACPAIProviderEnvLookupKeys(aiProviderID))
	unregisterCustomAIProviderRuntimes(aiProvider)
	if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for index := range aiProviders {
			if aiProviders[index].AIProviderID == aiProviderID {
				aiProviders[index].Lifecycle = model.AIProviderLifecycleDeleted
				return aiProviders, nil
			}
		}
		return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	}); err != nil {
		h.recordAIProviderDeleteError(ctx, aiProviderID, err)
		httputil.InternalErrorLog(ctx, c, "aiProvider.custom.finish-delete", err)
		return
	}
	keepBlocked = true
	c.JSON(http.StatusOK, model.AIProviderDeleteResponse{
		Code: 0,
		Result: model.AIProviderDeleteResult{
			Status:      "deleted",
			StopResults: stopResults,
			Impact:      impact,
		},
	})
}

func (h *Handler) stopJobsForAIProviderDeletion(
	ctx context.Context,
	jobIDs []string,
) ([]model.AIProviderDeleteStopResult, []string) {
	results := make([]model.AIProviderDeleteStopResult, 0, len(jobIDs))
	var stopErrors []string
	for _, jobID := range jobIDs {
		job, ok := h.jobService.Get(jobID)
		if !ok {
			continue
		}
		if job.Mode == model.JobModeGraph && job.GraphRunID != "" {
			_, err := h.graphService.StopRun(ctx, job.GraphRunID, "forced AI Provider deletion")
			if err == nil {
				err = h.waitForGraphJobSettled(ctx, job.ID, job.GraphRunID)
			}
			if err != nil {
				stopErrors = append(stopErrors, fmt.Sprintf(
					"job=%s graphRun=%s err=%v",
					job.ID,
					job.GraphRunID,
					err,
				))
				results = append(results, model.AIProviderDeleteStopResult{
					JobID: job.ID, GraphRunID: job.GraphRunID, Error: err.Error(),
				})
			} else {
				results = append(results, model.AIProviderDeleteStopResult{
					JobID: job.ID, GraphRunID: job.GraphRunID, Stopped: true,
				})
			}
			continue
		}
		if err := h.stopAndWait(ctx, job); err != nil {
			stopErrors = append(stopErrors, fmt.Sprintf("job=%s err=%v", job.ID, err))
			results = append(results, model.AIProviderDeleteStopResult{JobID: job.ID, Error: err.Error()})
		} else {
			results = append(results, model.AIProviderDeleteStopResult{JobID: job.ID, Stopped: true})
		}
	}
	return results, stopErrors
}

const aiProviderDeleteGraphStopTimeout = 30 * time.Second

func (h *Handler) waitForGraphJobSettled(ctx context.Context, jobID, runID string) error {
	waitCtx, cancel := context.WithTimeout(ctx, aiProviderDeleteGraphStopTimeout)
	defer cancel()
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()

	lastRunStatus := model.GraphRunStatus("")
	lastJobStatus := model.JobStatus("")
	for {
		status, err := h.graphService.GetRunStatus(waitCtx, runID)
		if err != nil {
			return fmt.Errorf(
				"load GraphRun while waiting for forced AI Provider deletion stop failed: job=%s graphRun=%s: %w",
				jobID,
				runID,
				err,
			)
		}
		if status != nil && status.Run != nil {
			lastRunStatus = status.Run.Status
		}
		job, exists := h.jobService.Get(jobID)
		if !exists {
			return fmt.Errorf(
				"bound Job disappeared while waiting for forced AI Provider deletion stop: job=%s graphRun=%s",
				jobID,
				runID,
			)
		}
		lastJobStatus = job.Status
		jobSettled := job.Status != model.JobStatusPending && job.Status != model.JobStatusRunning
		if graphRunSettled(lastRunStatus) && jobSettled {
			return nil
		}
		select {
		case <-waitCtx.Done():
			return fmt.Errorf(
				"timed out after %s waiting for GraphRun and bound Job to stop: job=%s jobStatus=%s graphRun=%s graphStatus=%s: %w",
				aiProviderDeleteGraphStopTimeout,
				jobID,
				lastJobStatus,
				runID,
				lastRunStatus,
				waitCtx.Err(),
			)
		case <-ticker.C:
		}
	}
}

func graphRunSettled(status model.GraphRunStatus) bool {
	switch status {
	case model.GraphRunStatusCompleted,
		model.GraphRunStatusFailed,
		model.GraphRunStatusStepStopped,
		model.GraphRunStatusSessionStopped,
		model.GraphRunStatusStopped,
		model.GraphRunStatusTimedOut,
		model.GraphRunStatusRecovering,
		model.GraphRunStatusAwaitingInput:
		return true
	default:
		return false
	}
}

func formatAIProviderDeleteStopResults(results []model.AIProviderDeleteStopResult) []string {
	lines := make([]string, 0, len(results))
	for _, result := range results {
		switch {
		case result.Error != "":
			lines = append(lines, fmt.Sprintf(
				"job=%s graphRun=%s stopped=false err=%s",
				result.JobID,
				result.GraphRunID,
				result.Error,
			))
		default:
			lines = append(lines, fmt.Sprintf(
				"job=%s graphRun=%s stopped=%t",
				result.JobID,
				result.GraphRunID,
				result.Stopped,
			))
		}
	}
	return lines
}

func (h *Handler) recordAIProviderDeleteError(ctx context.Context, aiProviderID string, deleteErr error) {
	_, _ = h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for index := range aiProviders {
			if aiProviders[index].AIProviderID == aiProviderID {
				aiProviders[index].DeleteError = deleteErr.Error()
				return aiProviders, nil
			}
		}
		return aiProviders, nil
	})
}

func (h *Handler) restoreCustomAIProviderActive(ctx context.Context, aiProviderID string) error {
	_, err := h.aiProviderCatalog.MutateCustom(ctx, func(aiProviders []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
		for index := range aiProviders {
			if aiProviders[index].AIProviderID == aiProviderID {
				aiProviders[index].Lifecycle = model.AIProviderLifecycleActive
				return aiProviders, nil
			}
		}
		return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	})
	return err
}

func unregisterCustomAIProviderRuntimes(aiProvider model.CustomAIProvider) {
	for _, revision := range aiProvider.Revisions {
		pkgacp.UnregisterAIProviderRuntime(catalog.RuntimeKey(aiProvider.AIProviderID, revision.Revision))
	}
}

func (h *Handler) reconcileOrphanedAIProviderSettings(ctx context.Context) error {
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		return fmt.Errorf("read settings for AI Provider reconciliation failed: %w", err)
	}
	customAIProviders, err := h.aiProviderCatalog.Custom(ctx)
	if err != nil {
		return fmt.Errorf("read custom AI Provider catalog for settings reconciliation failed: %w", err)
	}
	active := make(map[string]bool, len(customAIProviders))
	for _, aiProvider := range customAIProviders {
		if aiProvider.Lifecycle == model.AIProviderLifecycleActive ||
			(aiProvider.Lifecycle == model.AIProviderLifecycleDeleting && !aiProvider.DeleteCleanupStarted) {
			active[aiProvider.AIProviderID] = true
		}
	}
	// Recognize saved identifiers from before the built-in AI Provider was removed.
	retired := map[string]bool{"eino": true, "eino-cli": true, "eino-cli acp": true}
	candidates := make(map[string]bool)
	addCandidate := func(aiProviderID string) {
		if retired[aiProviderID] || strings.HasPrefix(aiProviderID, "custom-") {
			candidates[aiProviderID] = true
		}
	}
	for aiProviderID := range settings.ACPEnvVars {
		addCandidate(aiProviderID)
	}
	for aiProviderID := range settings.ACPEnvVersions {
		addCandidate(aiProviderID)
	}
	for aiProviderID := range settings.ACPProxyBindings {
		addCandidate(aiProviderID)
	}
	for aiProviderID := range settings.AIProviderPrefs {
		addCandidate(aiProviderID)
	}
	for _, roleAIProviderID := range []string{
		aiProviderRoleID(settings.TitleGenerationAIProvider),
		aiProviderRoleID(settings.GroupReplyAIProvider),
		imSessionAIProviderRoleID(settings.IMSessionAIProvider),
	} {
		addCandidate(roleAIProviderID)
	}
	for aiProviderID := range candidates {
		if active[aiProviderID] {
			continue
		}
		if err := h.settingsService.ClearAIProviderSettings(aiProviderID); err != nil {
			return fmt.Errorf("clear orphaned AI Provider settings for AIProviderID %q failed: %w", aiProviderID, err)
		}
	}
	for aiProviderID := range retired {
		if err := h.workspaceService.ClearAIProviderDefaults(aiProviderID); err != nil {
			return err
		}
	}
	return nil
}

func aiProviderRoleID(config *model.AIProviderRoleConfig) string {
	if config == nil {
		return ""
	}
	return config.AIProviderID
}

func imSessionAIProviderRoleID(config *model.IMSessionAIProviderConfig) string {
	if config == nil {
		return ""
	}
	return config.AIProviderID
}

func (h *Handler) reconcileDeletingAIProviders(ctx context.Context) {
	aiProviders, err := h.aiProviderCatalog.Custom(ctx)
	if err != nil {
		return
	}
	for _, aiProvider := range aiProviders {
		if aiProvider.Lifecycle != model.AIProviderLifecycleDeleting {
			continue
		}
		if !aiProvider.DeleteCleanupStarted {
			_, _ = h.aiProviderCatalog.MutateCustom(ctx, func(current []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
				for index := range current {
					if current[index].AIProviderID == aiProvider.AIProviderID {
						current[index].Lifecycle = model.AIProviderLifecycleActive
						current[index].DeleteError = ""
					}
				}
				return current, nil
			})
			continue
		}
		endDelete, _ := h.aiProviderExecutions.beginDelete(aiProvider.AIProviderID)
		if err := h.settingsService.ClearAIProviderSettings(aiProvider.AIProviderID); err != nil {
			h.recordAIProviderDeleteError(ctx, aiProvider.AIProviderID, err)
			endDelete(true)
			continue
		}
		if err := h.workspaceService.ClearAIProviderDefaults(aiProvider.AIProviderID); err != nil {
			h.recordAIProviderDeleteError(ctx, aiProvider.AIProviderID, err)
			endDelete(true)
			continue
		}
		if err := h.acpProbeCache.InvalidateAIProviderAndPersist(ctx, aiProvider.AIProviderID); err != nil {
			h.recordAIProviderDeleteError(ctx, aiProvider.AIProviderID, err)
			endDelete(true)
			continue
		}
		h.acpAIProviderService.DeleteByAIProviderIdentifiers(probe.ACPAIProviderEnvLookupKeys(aiProvider.AIProviderID))
		unregisterCustomAIProviderRuntimes(aiProvider)
		if _, err := h.aiProviderCatalog.MutateCustom(ctx, func(current []model.CustomAIProvider) ([]model.CustomAIProvider, error) {
			for index := range current {
				if current[index].AIProviderID == aiProvider.AIProviderID {
					current[index].Lifecycle = model.AIProviderLifecycleDeleted
					current[index].DeleteError = ""
					return current, nil
				}
			}
			return nil, fmt.Errorf("custom AIProviderID %q does not exist", aiProvider.AIProviderID)
		}); err != nil {
			h.recordAIProviderDeleteError(ctx, aiProvider.AIProviderID, err)
			endDelete(true)
			continue
		}
		endDelete(true)
	}
}

func (h *Handler) pruneUnreferencedAIProviderRevisions(ctx context.Context) error {
	referenced := make(map[string]map[string]bool)
	add := func(aiProviderID, revision string) {
		if aiProviderID == "" || revision == "" {
			return
		}
		if referenced[aiProviderID] == nil {
			referenced[aiProviderID] = make(map[string]bool)
		}
		referenced[aiProviderID][revision] = true
	}
	for _, job := range h.jobService.List() {
		for _, queued := range job.MessageQueue {
			add(queued.AIProviderID, queued.AIProviderRevision)
		}
		for _, sessionID := range jobAllSessionIDs(job) {
			session, ok := h.lookupSession(sessionID)
			if !ok || session == nil {
				return fmt.Errorf(
					"cannot safely prune AI Provider revisions because session %q for Job %q could not be loaded",
					sessionID,
					job.ID,
				)
			}
			if session.AIProviderID != "" && session.AIProviderRevision != "" {
				add(session.AIProviderID, session.AIProviderRevision)
				continue
			}
			if binding, found, err := h.aiProviderCatalog.ResolveLegacyBinding(ctx, session.Type); err == nil && found {
				add(binding.AIProviderID, binding.Revision)
			}
		}
		if job.GraphRunID == "" {
			continue
		}
		status, err := h.graphService.GetRunStatus(ctx, job.GraphRunID)
		if err != nil {
			return fmt.Errorf(
				"cannot safely prune AI Provider revisions because GraphRun %q for Job %q could not be loaded: %w",
				job.GraphRunID,
				job.ID,
				err,
			)
		}
		if status == nil || status.Run == nil {
			return fmt.Errorf(
				"cannot safely prune AI Provider revisions because GraphRun %q for Job %q has no run snapshot",
				job.GraphRunID,
				job.ID,
			)
		}
		run := status.Run
		if run.Status == model.GraphRunStatusCompleted {
			continue
		}
		for _, snapshot := range run.BaseSnapshot.AIProviderSnapshots {
			add(snapshot.AIProviderID, snapshot.Revision)
		}
		for _, version := range run.Versions {
			for _, snapshot := range version.AIProviderSnapshots {
				add(snapshot.AIProviderID, snapshot.Revision)
			}
		}
	}
	removed, err := h.aiProviderCatalog.PruneUnreferencedCustomRevisions(ctx, referenced)
	if err != nil {
		return fmt.Errorf("prune unreferenced custom AI Provider revisions failed: %w", err)
	}
	builtinRemoved, err := h.aiProviderCatalog.PruneUnreferencedBuiltinRevisions(ctx, referenced)
	if err != nil {
		return fmt.Errorf("prune unreferenced built-in AI Provider revisions failed: %w", err)
	}
	removed = append(removed, builtinRemoved...)
	if len(removed) == 0 {
		return nil
	}
	if err := h.acpProbeCache.InvalidateBindingsAndPersist(ctx, removed); err != nil {
		return fmt.Errorf("persist ACP cache after pruning AI Provider revisions failed: %w", err)
	}
	for _, binding := range removed {
		pkgacp.UnregisterAIProviderRuntime(binding.RuntimeKey)
	}
	return nil
}

func bindCustomAIProviderRequest(c *app.RequestContext, req *model.CustomAIProviderUpsertRequest) bool {
	if err := c.BindJSON(req); err != nil {
		httputil.BadRequest(c, "invalid request: "+err.Error())
		return false
	}
	return true
}

func validateCustomAIProviderRequest(req model.CustomAIProviderUpsertRequest) error {
	if strings.TrimSpace(req.DisplayName) == "" {
		return fmt.Errorf("display_name is required")
	}
	if strings.TrimSpace(req.Definition.Bin) == "" {
		return fmt.Errorf("definition.bin is required")
	}
	if strings.TrimSpace(req.Definition.ACPProgram) == "" {
		return fmt.Errorf("definition.acp_program is required")
	}
	return nil
}

func validateCustomRuntime(binding model.AIProviderRuntimeBinding) error {
	return validateInstalled(binding.Definition)
}

func validateInstalled(definition model.AIProviderRuntimeDefinition) error {
	status := (aiproviderinstall.Checker{}).Check(aiproviderinstall.Definition{
		Bin:        definition.Bin,
		ACPProgram: definition.ACPProgram,
	})
	if !status.Installed {
		return fmt.Errorf("custom AI Provider is not installed: %s", status.Error)
	}
	return nil
}

func toACPEnv(entries []model.AIProviderEnvironmentItem) []pkgacp.EnvVar {
	result := make([]pkgacp.EnvVar, 0, len(entries))
	for _, entry := range entries {
		if entry.Enabled && strings.TrimSpace(entry.Key) != "" {
			result = append(result, pkgacp.EnvVar{Key: strings.TrimSpace(entry.Key), Value: entry.Value})
		}
	}
	return result
}

func toSettingsEnv(entries []model.AIProviderEnvironmentItem) []model.ACPEnvVarEntry {
	result := make([]model.ACPEnvVarEntry, 0, len(entries))
	for _, entry := range entries {
		result = append(result, model.ACPEnvVarEntry{
			Key:     strings.TrimSpace(entry.Key),
			Value:   entry.Value,
			Enabled: entry.Enabled,
		})
	}
	return result
}

func newCustomAIProviderID() (string, error) {
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", fmt.Errorf("generate custom AIProviderID failed: %w", err)
	}
	return "custom-" + hex.EncodeToString(random[:]), nil
}

func (h *Handler) customAIProviderByID(ctx context.Context, aiProviderID string) (model.CustomAIProvider, error) {
	entry, found, err := h.aiProviderCatalog.Find(ctx, aiProviderID)
	if err != nil {
		return model.CustomAIProvider{}, err
	}
	if !found || entry.Source != model.AIProviderCatalogSourceCustom || entry.Custom == nil {
		return model.CustomAIProvider{}, fmt.Errorf("custom AIProviderID %q does not exist", aiProviderID)
	}
	return *entry.Custom, nil
}

func (h *Handler) catalogItemByID(ctx context.Context, aiProviderID string) (model.AIProviderCatalogItem, error) {
	items, err := h.aiProviderCatalog.ListItems(ctx)
	if err != nil {
		return model.AIProviderCatalogItem{}, err
	}
	for _, item := range items {
		if item.AIProviderID == aiProviderID {
			return item, nil
		}
	}
	return model.AIProviderCatalogItem{}, fmt.Errorf("AIProviderID %q is not visible in the management catalog", aiProviderID)
}

type definitionConflict struct {
	AIProviderID string
	DisplayName  string
	Lifecycle    model.AIProviderLifecycle
}

func findDefinitionOwner(aiProviders []model.CustomAIProvider, definition model.AIProviderRuntimeDefinition, exclude string) string {
	conflict := findDefinitionConflict(aiProviders, definition, exclude)
	return conflict.AIProviderID
}

func findDefinitionConflict(aiProviders []model.CustomAIProvider, definition model.AIProviderRuntimeDefinition, exclude string) definitionConflict {
	for _, builtin := range catalog.BuiltinSnapshot() {
		if catalog.DefinitionEqual(builtin.RuntimeDefinition(), definition) {
			return definitionConflict{AIProviderID: builtin.AIProviderID, DisplayName: builtin.DisplayName, Lifecycle: model.AIProviderLifecycleActive}
		}
		for _, identifier := range builtin.HistoricalIdentifiers {
			if identifier.Kind != catalog.IdentifierKindACPCommand {
				continue
			}
			historical, err := catalog.LegacyDefinition(identifier.Value)
			if err != nil {
				continue
			}
			historical.Bin = builtin.Bin
			if catalog.DefinitionEqual(historical, definition) {
				return definitionConflict{AIProviderID: builtin.AIProviderID, DisplayName: builtin.DisplayName, Lifecycle: model.AIProviderLifecycleActive}
			}
		}
	}
	for _, aiProvider := range aiProviders {
		if aiProvider.AIProviderID == exclude {
			continue
		}
		binding, err := catalog.BindingForCustom(aiProvider, aiProvider.CurrentRevision)
		if err == nil && catalog.DefinitionEqual(binding.Definition, definition) {
			return definitionConflict{AIProviderID: aiProvider.AIProviderID, DisplayName: aiProvider.DisplayName, Lifecycle: aiProvider.Lifecycle}
		}
	}
	return definitionConflict{}
}

func hasRevision(aiProvider model.CustomAIProvider, revision string) bool {
	for _, candidate := range aiProvider.Revisions {
		if candidate.Revision == revision {
			return true
		}
	}
	return false
}

func (h *Handler) aiProviderDeleteImpact(ctx context.Context, aiProviderID string) (model.AIProviderDeleteImpact, error) {
	impact := model.AIProviderDeleteImpact{AIProviderID: aiProviderID}
	settings, err := h.settingsService.GetSettings()
	if err != nil {
		return impact, fmt.Errorf("read AI Provider settings impact failed: %w", err)
	}
	if len(settings.ACPEnvVars[aiProviderID]) > 0 || settings.ACPEnvVersions[aiProviderID] > 0 {
		impact.ClearedSettings = append(impact.ClearedSettings, "environment")
	}
	if _, exists := settings.AIProviderPrefs[aiProviderID]; exists {
		impact.ClearedSettings = append(impact.ClearedSettings, "ai_provider_defaults")
	}
	if settings.TitleGenerationAIProvider != nil && settings.TitleGenerationAIProvider.AIProviderID == aiProviderID {
		impact.ClearedSettings = append(impact.ClearedSettings, "title_generation_ai_provider")
	}
	if settings.GroupReplyAIProvider != nil && settings.GroupReplyAIProvider.AIProviderID == aiProviderID {
		impact.ClearedSettings = append(impact.ClearedSettings, "group_reply_ai_provider")
	}
	if settings.IMSessionAIProvider != nil && settings.IMSessionAIProvider.AIProviderID == aiProviderID {
		impact.ClearedSettings = append(impact.ClearedSettings, "im_session_ai_provider")
	}

	workflows, warnings, err := h.graphService.ListWorkflows(ctx)
	if err != nil {
		return impact, fmt.Errorf("list GraphWorkflows for AI Provider deletion impact failed: %w", err)
	}
	if len(warnings) > 0 {
		var warningLines []string
		for _, warning := range warnings {
			warningLines = append(warningLines, fmt.Sprintf("%s: %s", warning.File, warning.Error))
		}
		return impact, fmt.Errorf(
			"cannot calculate complete AI Provider deletion impact because GraphWorkflow files failed to load:\n%s",
			strings.Join(warningLines, "\n"),
		)
	}
	workflowUsesAIProvider := make(map[string]bool)
	for _, workflow := range workflows {
		if workflow == nil {
			continue
		}
		for _, node := range workflow.Config.Nodes {
			matches, err := h.referenceMatchesAIProvider(ctx, "", node.Config.AIProviderType, aiProviderID)
			if err != nil {
				return impact, fmt.Errorf(
					"resolve GraphWorkflow %q node %q AI Provider reference failed: %w",
					workflow.ID,
					node.ID,
					err,
				)
			}
			if matches {
				workflowUsesAIProvider[workflow.ID] = true
				impact.RetainedWorkflows = append(impact.RetainedWorkflows, workflow.ID)
				break
			}
		}
	}
	schedules, err := h.scheduleDefinitions.List(ctx)
	if err != nil {
		return impact, fmt.Errorf("list schedules for AI Provider deletion impact failed: %w", err)
	}
	for _, schedule := range schedules {
		if schedule != nil && workflowUsesAIProvider[schedule.GraphWorkflowID] {
			impact.RetainedSchedules = append(impact.RetainedSchedules, schedule.ID)
		}
	}

	jobSeen := make(map[string]bool)
	sessionSeen := make(map[string]bool)
	for _, job := range h.jobService.List() {
		usesAIProvider, matchingSessions, err := h.jobReferencesAIProvider(ctx, job, aiProviderID)
		if err != nil {
			return impact, err
		}
		for _, sessionID := range matchingSessions {
			if !sessionSeen[sessionID] {
				sessionSeen[sessionID] = true
				impact.RetainedSessions = append(impact.RetainedSessions, sessionID)
			}
		}
		if usesAIProvider && !jobSeen[job.ID] {
			jobSeen[job.ID] = true
			impact.RetainedJobs = append(impact.RetainedJobs, job.ID)
		}
	}
	blocking, err := h.blockingJobsForAIProvider(ctx, aiProviderID)
	if err != nil {
		return impact, err
	}
	impact.BlockingJobIDs = blocking
	return impact, nil
}

func (h *Handler) blockingJobsForAIProvider(ctx context.Context, aiProviderID string) ([]string, error) {
	var blocking []string
	for _, job := range h.jobService.List() {
		if job.Status != model.JobStatusPending && job.Status != model.JobStatusRunning {
			continue
		}
		used, _, err := h.jobReferencesAIProvider(ctx, job, aiProviderID)
		if err != nil {
			return nil, err
		}
		if used {
			blocking = append(blocking, job.ID)
		}
	}
	return blocking, nil
}

func (h *Handler) jobReferencesAIProvider(
	ctx context.Context,
	job *model.Job,
	aiProviderID string,
) (bool, []string, error) {
	if job == nil {
		return false, nil, nil
	}
	usesAIProvider := false
	var matchingSessions []string
	for _, sessionID := range jobAllSessionIDs(job) {
		session, ok := h.lookupSession(sessionID)
		if !ok || session == nil {
			return false, nil, fmt.Errorf(
				"cannot confirm AI Provider references because session %q for Job %q could not be loaded",
				sessionID,
				job.ID,
			)
		}
		matches, err := h.referenceMatchesAIProvider(ctx, session.AIProviderID, session.Type, aiProviderID)
		if err != nil {
			return false, nil, fmt.Errorf(
				"resolve session %q AI Provider reference for Job %q failed: %w",
				sessionID,
				job.ID,
				err,
			)
		}
		if matches {
			usesAIProvider = true
			matchingSessions = append(matchingSessions, sessionID)
		}
	}
	if usesAIProvider || job.GraphRunID == "" {
		return usesAIProvider, matchingSessions, nil
	}

	status, err := h.graphService.GetRunStatus(ctx, job.GraphRunID)
	if err != nil {
		return false, nil, fmt.Errorf(
			"cannot confirm AI Provider references because GraphRun %q for Job %q could not be loaded: %w",
			job.GraphRunID,
			job.ID,
			err,
		)
	}
	if status == nil || status.Run == nil {
		return false, nil, fmt.Errorf(
			"cannot confirm AI Provider references because GraphRun %q for Job %q has no run snapshot",
			job.GraphRunID,
			job.ID,
		)
	}
	checkSnapshots := func(
		location string,
		snapshots map[string]model.GraphAIProviderSnapshot,
	) (bool, error) {
		for nodeID, snapshot := range snapshots {
			matches, err := h.referenceMatchesAIProvider(ctx, snapshot.AIProviderID, snapshot.AIProviderType, aiProviderID)
			if err != nil {
				return false, fmt.Errorf(
					"resolve GraphRun %q %s node %q AI Provider reference failed: %w",
					job.GraphRunID,
					location,
					nodeID,
					err,
				)
			}
			if matches {
				return true, nil
			}
		}
		return false, nil
	}
	if matches, err := checkSnapshots("base snapshot", status.Run.BaseSnapshot.AIProviderSnapshots); err != nil {
		return false, nil, err
	} else if matches {
		return true, matchingSessions, nil
	}
	for _, version := range status.Run.Versions {
		matches, err := checkSnapshots(
			fmt.Sprintf("version %d", version.Version),
			version.AIProviderSnapshots,
		)
		if err != nil {
			return false, nil, err
		}
		if matches {
			return true, matchingSessions, nil
		}
	}
	return false, matchingSessions, nil
}

func (h *Handler) referenceMatchesAIProvider(
	ctx context.Context,
	stableID string,
	legacyReference string,
	aiProviderID string,
) (bool, error) {
	if stableID != "" {
		return stableID == aiProviderID, nil
	}
	if legacyReference == "" {
		return false, nil
	}
	resolved, found, err := h.aiProviderCatalog.Resolve(ctx, legacyReference)
	if err != nil {
		return false, fmt.Errorf("resolve legacy AI Provider reference %q failed: %w", legacyReference, err)
	}
	return found && resolved.AIProviderID == aiProviderID, nil
}
