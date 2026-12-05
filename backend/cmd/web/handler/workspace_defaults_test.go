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
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/services/workspace"
	"github.com/fanlv/quartet/backend/types/model"
)

func TestWorkspaceCreateRejectsUnknownAndNonActiveDefaultAIProviders(t *testing.T) {
	for _, lifecycle := range []model.AIProviderLifecycle{
		model.AIProviderLifecycleDeleting,
		model.AIProviderLifecycleDeleted,
	} {
		t.Run(string(lifecycle), func(t *testing.T) {
			h, root := workspaceDefaultsTestHandler(t, []model.CustomAIProvider{
				workspaceDefaultsTestAIProvider("custom-not-active", lifecycle),
			})
			status := performWorkspaceCreate(t, h, "custom-not-active", "", filepath.Join(root, "workdir"))
			if status != http.StatusBadRequest {
				t.Fatalf("status = %d, want %d", status, http.StatusBadRequest)
			}
		})
	}

	h, root := workspaceDefaultsTestHandler(t, nil)
	status := performWorkspaceCreate(t, h, "custom-unknown", "", filepath.Join(root, "unknown"))
	if status != http.StatusBadRequest {
		t.Fatalf("unknown AI Provider status = %d, want %d", status, http.StatusBadRequest)
	}
}

func TestWorkspaceCreateRejectsDefaultModelWithoutAIProvider(t *testing.T) {
	h, root := workspaceDefaultsTestHandler(t, nil)
	status := performWorkspaceCreate(t, h, "", "orphan-model", filepath.Join(root, "workdir"))
	if status != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", status, http.StatusBadRequest)
	}
}

func TestWorkspacePatchRejectsStaleVersionWithConflict(t *testing.T) {
	h, _ := workspaceDefaultsTestHandler(t, nil)
	current, ok := h.workspaceService.Get("ws-1")
	if !ok {
		t.Fatal("default workspace not found")
	}
	engine := route.NewEngine(config.NewOptions(nil))
	engine.PATCH("/api/v1/workspace/:id", h.WorkspaceUpdate)
	body, err := json.Marshal(model.UpdateWorkspaceRequest{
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
		"/api/v1/workspace/ws-1",
		&ut.Body{Body: bytes.NewReader(body), Len: len(body)},
		ut.Header{Key: "Content-Type", Value: "application/json"},
	)
	if status := recorder.Result().StatusCode(); status != http.StatusConflict {
		t.Fatalf("status = %d body=%s, want %d", status, recorder.Result().Body(), http.StatusConflict)
	}
}

func workspaceDefaultsTestHandler(t *testing.T, aiProviders []model.CustomAIProvider) (*Handler, string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))
	ctx := context.Background()

	wss, err := workspace.NewService()
	if err != nil {
		t.Fatalf("create workspace service: %v", err)
	}
	aiProviderCatalog, err := catalog.NewService()
	if err != nil {
		t.Fatalf("create AI Provider catalog: %v", err)
	}
	if err := aiProviderCatalog.SaveCustom(ctx, aiProviders); err != nil {
		t.Fatalf("persist custom AI Providers: %v", err)
	}
	return &Handler{
		workspaceService:  wss,
		aiProviderCatalog: aiProviderCatalog,
		settingsService:   &reconcileSettingsService{},
	}, root
}

func workspaceDefaultsTestAIProvider(
	aiProviderID string,
	lifecycle model.AIProviderLifecycle,
) model.CustomAIProvider {
	aiProvider := deletingAIProviderForReconcileTest(aiProviderID)
	aiProvider.Lifecycle = lifecycle
	aiProvider.DeleteCleanupStarted = lifecycle != model.AIProviderLifecycleActive
	return aiProvider
}

func performWorkspaceCreate(t *testing.T, h *Handler, aiProviderID, modelID, workdir string) int {
	t.Helper()
	engine := route.NewEngine(config.NewOptions(nil))
	engine.POST("/api/v1/workspace/create", h.WorkspaceCreate)
	body, err := json.Marshal(model.CreateWorkspaceRequest{
		Title:             "Workspace",
		Workdir:           workdir,
		DefaultAIProvider: aiProviderID,
		DefaultModel:      modelID,
	})
	if err != nil {
		t.Fatal(err)
	}
	recorder := ut.PerformRequest(
		engine,
		http.MethodPost,
		"/api/v1/workspace/create",
		&ut.Body{Body: bytes.NewReader(body), Len: len(body)},
		ut.Header{Key: "Content-Type", Value: "application/json"},
	)
	return recorder.Result().StatusCode()
}
