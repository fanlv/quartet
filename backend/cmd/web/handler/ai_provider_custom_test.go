package handler

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fanlv/quartet/backend/services/aiprovider/acp"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/config"
	"github.com/fanlv/quartet/backend/services/workspace"
	"github.com/fanlv/quartet/backend/types/consts"
	"github.com/fanlv/quartet/backend/types/model"
)

type reconcileSettingsService struct {
	config.SettingsService
	clearCalls []string
}

func (s *reconcileSettingsService) ClearAIProviderSettings(aiProviderID string) error {
	s.clearCalls = append(s.clearCalls, aiProviderID)
	return nil
}

func (s *reconcileSettingsService) GetACPEnvVersion(string) int64 { return 0 }

type reconcileWorkspaceService struct {
	workspace.Service
	clearCalls []string
	clearErr   error
}

func (s *reconcileWorkspaceService) ClearAIProviderDefaults(aiProviderID string) error {
	s.clearCalls = append(s.clearCalls, aiProviderID)
	return s.clearErr
}

type reconcileACPService struct {
	acp.ACPService
	deleteCalls [][]string
}

func (s *reconcileACPService) DeleteByAIProviderIdentifiers(identifiers []string) int {
	s.deleteCalls = append(s.deleteCalls, append([]string(nil), identifiers...))
	return 0
}

func TestReconcileDeletingai_providers_RestartClearsWorkspaceDefaults(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))
	ctx := context.Background()
	const (
		aiProviderID = "custom-restart-delete"
		modelID      = "model-before-delete"
	)

	beforeRestart, err := workspace.NewService()
	if err != nil {
		t.Fatalf("create workspace service before restart: %v", err)
	}
	defaultWorkspace, ok := beforeRestart.Get(consts.DefaultWorkspaceID)
	if !ok {
		t.Fatalf("default workspace %q not found", consts.DefaultWorkspaceID)
	}
	if _, err := beforeRestart.Patch(
		defaultWorkspace.ID, defaultWorkspace.Version, workspace.Patch{
			DefaultAIProvider: stringPointerForReconcileTest(aiProviderID),
			DefaultModel:      stringPointerForReconcileTest(modelID),
		},
	); err != nil {
		t.Fatalf("persist workspace defaults before restart: %v", err)
	}

	beforeRestartCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("create AI Provider catalog before restart: %v", err)
	}
	if err := beforeRestartCatalog.SaveCustom(ctx, []model.CustomAIProvider{deletingAIProviderForReconcileTest(aiProviderID)}); err != nil {
		t.Fatalf("persist deleting AI Provider before restart: %v", err)
	}

	// Construct fresh services from disk to model the startup recovery path.
	afterRestart, err := workspace.NewService()
	if err != nil {
		t.Fatalf("reload workspace service after restart: %v", err)
	}
	afterRestartCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("reload AI Provider catalog after restart: %v", err)
	}
	probeCache, err := probe.NewCacheService(nil)
	if err != nil {
		t.Fatalf("create ACP probe cache: %v", err)
	}
	settings := &reconcileSettingsService{}
	acpService := &reconcileACPService{}
	h := &Handler{
		aiProviderCatalog:    afterRestartCatalog,
		aiProviderExecutions: newAIProviderExecutionGate(),
		settingsService:      settings,
		workspaceService:     afterRestart,
		acpProbeCache:        probeCache,
		acpAIProviderService: acpService,
	}

	h.reconcileDeletingAIProviders(ctx)

	reloadedWorkspaces, err := workspace.NewService()
	if err != nil {
		t.Fatalf("reload workspace service after reconciliation: %v", err)
	}
	gotWorkspace, ok := reloadedWorkspaces.Get(consts.DefaultWorkspaceID)
	if !ok {
		t.Fatalf("default workspace %q not found after reconciliation", consts.DefaultWorkspaceID)
	}
	if gotWorkspace.DefaultAIProvider != "" || gotWorkspace.DefaultModel != "" {
		t.Fatalf(
			"workspace defaults after reconciliation = (%q, %q), want empty",
			gotWorkspace.DefaultAIProvider,
			gotWorkspace.DefaultModel,
		)
	}
	gotAIProvider := customAIProviderForReconcileTest(t, afterRestartCatalog, aiProviderID)
	if gotAIProvider.Lifecycle != model.AIProviderLifecycleDeleted {
		t.Fatalf("AI Provider lifecycle = %q, want %q", gotAIProvider.Lifecycle, model.AIProviderLifecycleDeleted)
	}
	if gotAIProvider.DeleteError != "" {
		t.Fatalf("AI Provider delete error = %q, want empty", gotAIProvider.DeleteError)
	}
	if len(settings.clearCalls) != 1 || settings.clearCalls[0] != aiProviderID {
		t.Fatalf("settings cleanup calls = %v, want [%s]", settings.clearCalls, aiProviderID)
	}
	if len(acpService.deleteCalls) != 1 {
		t.Fatalf("ACP cleanup calls = %d, want 1", len(acpService.deleteCalls))
	}
}

func stringPointerForReconcileTest(value string) *string { return &value }

func TestReconcileDeletingai_providers_WorkspaceCleanupFailureKeepsDeleting(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	ctx := context.Background()
	const aiProviderID = "custom-workspace-cleanup-failure"

	aiProviderCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("create AI Provider catalog: %v", err)
	}
	if err := aiProviderCatalog.SaveCustom(ctx, []model.CustomAIProvider{deletingAIProviderForReconcileTest(aiProviderID)}); err != nil {
		t.Fatalf("persist deleting AI Provider: %v", err)
	}
	probeCache, err := probe.NewCacheService(nil)
	if err != nil {
		t.Fatalf("create ACP probe cache: %v", err)
	}
	cleanupErr := errors.New("workspace storage unavailable")
	workspaces := &reconcileWorkspaceService{clearErr: cleanupErr}
	acpService := &reconcileACPService{}
	h := &Handler{
		aiProviderCatalog:    aiProviderCatalog,
		aiProviderExecutions: newAIProviderExecutionGate(),
		settingsService:      &reconcileSettingsService{},
		workspaceService:     workspaces,
		acpProbeCache:        probeCache,
		acpAIProviderService: acpService,
	}

	h.reconcileDeletingAIProviders(ctx)

	gotAIProvider := customAIProviderForReconcileTest(t, aiProviderCatalog, aiProviderID)
	if gotAIProvider.Lifecycle != model.AIProviderLifecycleDeleting {
		t.Fatalf("AI Provider lifecycle = %q, want %q", gotAIProvider.Lifecycle, model.AIProviderLifecycleDeleting)
	}
	if !gotAIProvider.DeleteCleanupStarted {
		t.Fatal("DeleteCleanupStarted = false, want true")
	}
	if !strings.Contains(gotAIProvider.DeleteError, cleanupErr.Error()) {
		t.Fatalf("AI Provider delete error = %q, want it to contain %q", gotAIProvider.DeleteError, cleanupErr)
	}
	if len(workspaces.clearCalls) != 1 || workspaces.clearCalls[0] != aiProviderID {
		t.Fatalf("workspace cleanup calls = %v, want [%s]", workspaces.clearCalls, aiProviderID)
	}
	if len(acpService.deleteCalls) != 0 {
		t.Fatalf("ACP cleanup calls = %d, want 0 after workspace cleanup failure", len(acpService.deleteCalls))
	}
	if release, acquired := h.aiProviderExecutions.acquireExecution(aiProviderID); acquired {
		release()
		t.Fatal("AI Provider execution gate accepted a deleting AI Provider after cleanup failure")
	}
}

func deletingAIProviderForReconcileTest(aiProviderID string) model.CustomAIProvider {
	definition := model.AIProviderRuntimeDefinition{
		Bin:        "reconcile-test-bin",
		ACPProgram: "reconcile-test-program",
		ACPArgs:    []string{"serve"},
	}
	revision := catalog.RevisionForDefinition(definition)
	return model.CustomAIProvider{
		AIProviderID:         aiProviderID,
		DisplayName:          "Reconcile Test AI Provider",
		Lifecycle:            model.AIProviderLifecycleDeleting,
		DeleteCleanupStarted: true,
		DeleteError:          "previous cleanup failure",
		CurrentRevision:      revision,
		Revisions: []model.AIProviderRuntimeRevision{{
			Revision:   revision,
			Definition: definition,
		}},
	}
}

func customAIProviderForReconcileTest(
	t *testing.T,
	service *catalog.Service,
	aiProviderID string,
) model.CustomAIProvider {
	t.Helper()
	aiProviders, err := service.Custom(context.Background())
	if err != nil {
		t.Fatalf("read custom AI Providers: %v", err)
	}
	for _, aiProvider := range aiProviders {
		if aiProvider.AIProviderID == aiProviderID {
			return aiProvider
		}
	}
	t.Fatalf("custom AI Provider %q not found", aiProviderID)
	return model.CustomAIProvider{}
}

var _ config.SettingsService = (*reconcileSettingsService)(nil)
var _ workspace.Service = (*reconcileWorkspaceService)(nil)
var _ acp.ACPService = (*reconcileACPService)(nil)
