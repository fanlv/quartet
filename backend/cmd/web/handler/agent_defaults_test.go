package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/cloudwego/hertz/pkg/common/config"
	"github.com/cloudwego/hertz/pkg/common/ut"
	"github.com/cloudwego/hertz/pkg/route"
	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/types/model"
)

func TestAgentCreateRejectsUnknownAndNonActiveDefaultAIProviders(t *testing.T) {
	for _, lifecycle := range []model.AIProviderLifecycle{
		model.AIProviderLifecycleDeleting,
		model.AIProviderLifecycleDeleted,
	} {
		t.Run(string(lifecycle), func(t *testing.T) {
			h, root := agentDefaultsTestHandler(t, []model.CustomAIProvider{
				agentDefaultsTestAIProvider("custom-not-active", lifecycle),
			})
			status := performAgentCreate(t, h, "custom-not-active", "", filepath.Join(root, "workdir"))
			if status != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d", status, http.StatusBadRequest)
			}
		})
	}

	h, root := agentDefaultsTestHandler(t, nil)
	status := performAgentCreate(t, h, "custom-unknown", "", filepath.Join(root, "unknown"))
	if status != http.StatusBadRequest {
		t.Fatalf("unknown AI Provider status = %d, want %d", status, http.StatusBadRequest)
	}
}

func TestAgentCreateRejectsDefaultModelWithoutAIProvider(t *testing.T) {
	h, root := agentDefaultsTestHandler(t, nil)
	status := performAgentCreate(t, h, "", "orphan-model", filepath.Join(root, "workdir"))
	if status != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", status, http.StatusBadRequest)
	}
}

func TestAgentPatchRejectsStaleVersionWithConflict(t *testing.T) {
	h, _ := agentDefaultsTestHandler(t, nil)
	id, err := h.agents.MainAgentID()
	if err != nil {
		t.Fatal(err)
	}
	current, ok := h.agentService.Find(id)
	if !ok {
		t.Fatal("default agent not found")
	}
	engine := route.NewEngine(config.NewOptions(nil))
	engine.PATCH("/api/v1/agent/:id", h.AgentUpdate)
	body, err := json.Marshal(model.AgentSettingsRequest{
		ExpectedVersion:   current.Version + 1,
		DefaultAIProvider: stringPointerForReconcileTest(""),
		DefaultModel:      stringPointerForReconcileTest(""),
	})
	if err != nil {
		t.Fatal(err)
	}
	recorder := ut.PerformRequest(
		engine,
		http.MethodPatch,
		"/api/v1/agent/"+id,
		&ut.Body{Body: bytes.NewReader(body), Len: len(body)},
		ut.Header{Key: "Content-Type", Value: "application/json"},
	)
	if status := recorder.Result().StatusCode(); status != http.StatusConflict {
		t.Fatalf("status = %d body=%s, want %d", status, recorder.Result().Body(), http.StatusConflict)
	}
}

func agentDefaultsTestHandler(t *testing.T, aiProviders []model.CustomAIProvider) (*Handler, string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))
	ctx := context.Background()

	agents, err := agent.NewService(ctx, nil)
	if err != nil {
		t.Fatalf("create agent service: %v", err)
	}
	aiProviderCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("create AI Provider catalog: %v", err)
	}
	if err := aiProviderCatalog.SaveCustom(ctx, aiProviders); err != nil {
		t.Fatalf("persist custom AI Providers: %v", err)
	}
	return &Handler{
		agentService: agents, agents: agents,
		aiProviderCatalog: aiProviderCatalog,
		settingsService:   &reconcileSettingsService{},
	}, root
}

func agentDefaultsTestAIProvider(
	aiProviderID string,
	lifecycle model.AIProviderLifecycle,
) model.CustomAIProvider {
	aiProvider := deletingAIProviderForReconcileTest(aiProviderID)
	aiProvider.Lifecycle = lifecycle
	aiProvider.DeleteCleanupStarted = lifecycle != model.AIProviderLifecycleActive
	return aiProvider
}

func performAgentCreate(t *testing.T, h *Handler, aiProviderID, modelID, workdir string) int {
	t.Helper()
	engine := route.NewEngine(config.NewOptions(nil))
	engine.POST("/api/v1/agent/create", h.AgentCreate)
	body, err := json.Marshal(model.AgentSettingsRequest{
		Title:             stringPointerForReconcileTest("Agent"),
		Workdir:           &workdir,
		DefaultAIProvider: &aiProviderID,
		DefaultModel:      &modelID,
	})
	if err != nil {
		t.Fatal(err)
	}
	recorder := ut.PerformRequest(
		engine,
		http.MethodPost,
		"/api/v1/agent/create",
		&ut.Body{Body: bytes.NewReader(body), Len: len(body)},
		ut.Header{Key: "Content-Type", Value: "application/json"},
	)
	return recorder.Result().StatusCode()
}
