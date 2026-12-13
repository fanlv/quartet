package handler

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/services/aiprovider/acp"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/config"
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

type reconcileACPService struct {
	acp.ACPService
	deleteCalls [][]string
}

func (s *reconcileACPService) DeleteByAIProviderIdentifiers(identifiers []string) int {
	s.deleteCalls = append(s.deleteCalls, append([]string(nil), identifiers...))
	return 0
}

func TestReconcileDeletingai_providers_RestartPreservesAgentDefaults(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))
	ctx := context.Background()
	const (
		aiProviderID = "custom-restart-delete"
		modelID      = "model-before-delete"
	)

	beforeRestart, err := agent.NewService(ctx, nil)
	if err != nil {
		t.Fatalf("create agent service before restart: %v", err)
	}
	id, err := beforeRestart.MainAgentID()
	if err != nil {
		t.Fatal(err)
	}
	current, err := beforeRestart.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := beforeRestart.Update(id, model.AgentSettingsRequest{
		ExpectedVersion:   current.Summary().Version,
		DefaultAIProvider: stringPointerForReconcileTest(aiProviderID),
		DefaultModel:      stringPointerForReconcileTest(modelID),
	}); err != nil {
		t.Fatalf("persist Agent defaults before restart: %v", err)
	}

	beforeRestartCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("create AI Provider catalog before restart: %v", err)
	}
	if err := beforeRestartCatalog.SaveCustom(ctx, []model.CustomAIProvider{deletingAIProviderForReconcileTest(aiProviderID)}); err != nil {
		t.Fatalf("persist deleting AI Provider before restart: %v", err)
	}

	// Construct fresh services from disk to model the startup recovery path.
	afterRestart, err := agent.NewService(ctx, nil)
	if err != nil {
		t.Fatalf("reload agent service after restart: %v", err)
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
		agentService:         afterRestart,
		acpProbeCache:        probeCache,
		acpAIProviderService: acpService,
	}

	h.reconcileDeletingAIProviders(ctx)

	reloadedAgents, err := agent.NewService(ctx, nil)
	if err != nil {
		t.Fatalf("reload agent service after reconciliation: %v", err)
	}
	gotAgent, ok := reloadedAgents.Find(id)
	if !ok {
		t.Fatalf("default agent %q not found after reconciliation", id)
	}
	if gotAgent.DefaultAIProvider != aiProviderID || gotAgent.DefaultModel != modelID {
		t.Fatalf(
			"agent defaults after reconciliation = (%q, %q), want the stored choices",
			gotAgent.DefaultAIProvider,
			gotAgent.DefaultModel,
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
var _ acp.ACPService = (*reconcileACPService)(nil)
