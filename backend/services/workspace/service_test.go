package workspace

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
)

type fakeWorkspaceRepo struct {
	removeErr error
	saveErrOn int
	saves     int
	stored    map[string]*model.Workspace
}

func (r *fakeWorkspaceRepo) Save(id string, ws *model.Workspace) error {
	r.saves++
	if r.saveErrOn > 0 && r.saves == r.saveErrOn {
		return errors.New("save failed")
	}
	if r.stored == nil {
		r.stored = make(map[string]*model.Workspace)
	}
	clone := *ws
	r.stored[id] = &clone
	return nil
}

func (r *fakeWorkspaceRepo) Load(id string) (*model.Workspace, error) {
	if ws, ok := r.stored[id]; ok {
		clone := *ws
		return &clone, nil
	}
	return nil, errors.New("not found")
}

func (r *fakeWorkspaceRepo) ListIDs() ([]string, error) { return nil, nil }

func (r *fakeWorkspaceRepo) LoadAll() ([]*model.Workspace, error) { return nil, nil }

func (r *fakeWorkspaceRepo) SweepDeleted() error { return nil }

func (r *fakeWorkspaceRepo) RemoveDir(id string) error { return r.removeErr }

func TestDeleteRollbackBumpsRevision(t *testing.T) {
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:        "ws-test",
				Title:     "test",
				Workdir:   "/tmp/ws-test",
				CreatedAt: now,
				UpdatedAt: now,
			},
		},
		repo: repo,
	}

	if err := svc.MarkDeleted("ws-test"); err != nil {
		t.Fatalf("MarkDeleted() error = %v", err)
	}
	markedRevision := svc.Revision()
	if markedRevision == 0 {
		t.Fatalf("expected revision to increase after MarkDeleted")
	}

	repo.removeErr = errors.New("disk busy")
	if err := svc.Delete("ws-test"); err == nil {
		t.Fatalf("Delete() error = nil, want remove failure")
	}

	if got := svc.Revision(); got != markedRevision+1 {
		t.Fatalf("Revision() = %d, want %d after rollback", got, markedRevision+1)
	}
	ws := svc.workspaces["ws-test"]
	if ws == nil {
		t.Fatalf("workspace removed from map after rollback")
	}
	if ws.Deleted {
		t.Fatalf("workspace remains deleted after rollback")
	}
	if repo.saves != 2 {
		t.Fatalf("repo.Save calls = %d, want 2 (mark deleted + rollback)", repo.saves)
	}
}

func TestDeleteRollback_SaveFailsStillRollsMemory(t *testing.T) {
	now := time.Now()
	repo := &fakeWorkspaceRepo{saveErrOn: 2}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:        "ws-test",
				Title:     "test",
				Workdir:   "/tmp/ws-test",
				CreatedAt: now,
				UpdatedAt: now,
			},
		},
		repo: repo,
	}

	if err := svc.MarkDeleted("ws-test"); err != nil {
		t.Fatalf("MarkDeleted() error = %v", err)
	}
	markedRevision := svc.Revision()
	if markedRevision == 0 {
		t.Fatalf("expected revision to increase after MarkDeleted")
	}

	repo.removeErr = errors.New("disk busy")
	if err := svc.Delete("ws-test"); err == nil {
		t.Fatalf("Delete() error = nil, want remove failure")
	}

	if got := svc.Revision(); got != markedRevision+1 {
		t.Fatalf("Revision() = %d, want %d after rollback", got, markedRevision+1)
	}
	ws := svc.workspaces["ws-test"]
	if ws == nil {
		t.Fatalf("workspace removed from map after rollback")
	}
	if ws.Deleted {
		t.Fatalf("workspace remains deleted after rollback even when save failed")
	}
	if repo.saves != 2 {
		t.Fatalf("repo.Save calls = %d, want 2 (mark deleted + rollback attempt)", repo.saves)
	}
}

func TestServiceCreate_ValidatesWorkdir(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))

	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{workspaces: make(map[string]*model.Workspace), repo: repo}

	wsBad := model.NewWorkspace("t", "d", "evil")
	if err := svc.Create(wsBad); err == nil {
		t.Fatalf("Create(bad) unexpectedly succeeded")
	}
	if _, ok := svc.workspaces[wsBad.ID]; ok {
		t.Fatalf("bad workspace persisted in memory")
	}

	wsGood := model.NewWorkspace("t", "d", filepath.Join(root, "workspaces", "ws-a"))
	if err := svc.Create(wsGood); err != nil {
		t.Fatalf("Create(good) error = %v", err)
	}
	if _, ok := svc.workspaces[wsGood.ID]; !ok {
		t.Fatalf("good workspace not persisted in memory")
	}
}

func TestServiceCreate_PersistsDefaultAIProviderAndModel(t *testing.T) {
	root := t.TempDir()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{workspaces: make(map[string]*model.Workspace), repo: repo}
	ws := model.NewWorkspace("t", "d", filepath.Join(root, "workspaces", "ws-prefs"))
	ws.DefaultAIProvider = "ai-provider-a"
	ws.DefaultModel = "model-a"

	if err := svc.Create(ws); err != nil {
		t.Fatalf("Create() error = %v", err)
	}

	got, ok := svc.Get(ws.ID)
	if !ok {
		t.Fatalf("created workspace not found")
	}
	if got.DefaultAIProvider != "ai-provider-a" || got.DefaultModel != "model-a" {
		t.Fatalf("Get() prefs = (%q, %q), want (ai-provider-a, model-a)", got.DefaultAIProvider, got.DefaultModel)
	}
	stored := repo.stored[ws.ID]
	if stored == nil {
		t.Fatalf("workspace not saved")
	}
	if stored.DefaultAIProvider != "ai-provider-a" || stored.DefaultModel != "model-a" {
		t.Fatalf("stored prefs = (%q, %q), want (ai-provider-a, model-a)", stored.DefaultAIProvider, stored.DefaultModel)
	}
}

func TestServiceUpdate_ValidatesWorkdir(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))

	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:        "ws-test",
				Title:     "test",
				Workdir:   filepath.Join(root, "workspaces", "ws-test"),
				CreatedAt: now,
				UpdatedAt: now,
			},
		},
		repo: repo,
	}

	bad := "evil"
	if _, err := svc.Patch("ws-test", 1, Patch{Workdir: &bad}); err == nil {
		t.Fatalf("Patch(bad) unexpectedly succeeded")
	}
	if svc.workspaces["ws-test"].Workdir == bad {
		t.Fatalf("bad workdir applied in memory")
	}
}

func TestServiceUpdate_PersistsDefaultAIProviderAndModel(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:                "ws-test",
				Version:           1,
				Title:             "test",
				Workdir:           filepath.Join(root, "workspaces", "ws-test"),
				DefaultAIProvider: "old-ai-provider",
				DefaultModel:      "old-model",
				CreatedAt:         now,
				UpdatedAt:         now,
			},
		},
		repo: repo,
	}

	title, description := "t2", "d2"
	workdir := filepath.Join(root, "workspaces", "ws-test")
	aiProvider, modelID := "ai-provider-b", "model-b"
	got, err := svc.Patch("ws-test", 1, Patch{
		Title: &title, Description: &description, Workdir: &workdir,
		DefaultAIProvider: &aiProvider, DefaultModel: &modelID,
	})
	if err != nil {
		t.Fatalf("Update() error = %v", err)
	}
	if got.DefaultAIProvider != "ai-provider-b" || got.DefaultModel != "model-b" {
		t.Fatalf("Update() prefs = (%q, %q), want (ai-provider-b, model-b)", got.DefaultAIProvider, got.DefaultModel)
	}
	inMemory := svc.workspaces["ws-test"]
	if inMemory.DefaultAIProvider != "ai-provider-b" || inMemory.DefaultModel != "model-b" {
		t.Fatalf("in-memory prefs = (%q, %q), want (ai-provider-b, model-b)", inMemory.DefaultAIProvider, inMemory.DefaultModel)
	}
	stored := repo.stored["ws-test"]
	if stored == nil {
		t.Fatalf("workspace not saved")
	}
	if stored.DefaultAIProvider != "ai-provider-b" || stored.DefaultModel != "model-b" {
		t.Fatalf("stored prefs = (%q, %q), want (ai-provider-b, model-b)", stored.DefaultAIProvider, stored.DefaultModel)
	}
}

func TestServiceUpdate_ClearsDefaultAIProviderAndModel(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:                "ws-test",
				Version:           1,
				Title:             "test",
				Workdir:           filepath.Join(root, "workspaces", "ws-test"),
				DefaultAIProvider: "old-ai-provider",
				DefaultModel:      "old-model",
				CreatedAt:         now,
				UpdatedAt:         now,
			},
		},
		repo: repo,
	}

	empty := ""
	got, err := svc.Patch("ws-test", 1, Patch{DefaultAIProvider: &empty, DefaultModel: &empty})
	if err != nil {
		t.Fatalf("Update(clear) error = %v", err)
	}
	if got.DefaultAIProvider != "" || got.DefaultModel != "" {
		t.Fatalf("Update(clear) prefs = (%q, %q), want empty", got.DefaultAIProvider, got.DefaultModel)
	}
	inMemory := svc.workspaces["ws-test"]
	if inMemory.DefaultAIProvider != "" || inMemory.DefaultModel != "" {
		t.Fatalf("in-memory prefs = (%q, %q), want empty", inMemory.DefaultAIProvider, inMemory.DefaultModel)
	}
	stored := repo.stored["ws-test"]
	if stored == nil {
		t.Fatalf("workspace not saved")
	}
	if stored.DefaultAIProvider != "" || stored.DefaultModel != "" {
		t.Fatalf("stored prefs = (%q, %q), want empty", stored.DefaultAIProvider, stored.DefaultModel)
	}
}

func TestServiceDefaultsUpdateDoesNotOverwriteConcurrentMetadata(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {
				ID:          "ws-test",
				Version:     1,
				Title:       "old title",
				Description: "old description",
				Workdir:     filepath.Join(root, "workspaces", "old"),
				CreatedAt:   now,
				UpdatedAt:   now,
			},
		},
		repo: repo,
	}
	concurrentTitle := "concurrent title"
	if _, err := svc.Patch("ws-test", 1, Patch{Title: &concurrentTitle}); err != nil {
		t.Fatalf("concurrent metadata update: %v", err)
	}
	aiProvider, modelID := "ai-provider-new", "model-new"
	if _, err := svc.Patch("ws-test", 2, Patch{DefaultAIProvider: &aiProvider, DefaultModel: &modelID}); err != nil {
		t.Fatalf("defaults update: %v", err)
	}

	got, _ := svc.Get("ws-test")
	if got.Title != "concurrent title" || got.Description != "old description" ||
		got.Workdir != filepath.Join(root, "workspaces", "old") {
		t.Fatalf("defaults update overwrote concurrent metadata: %+v", got)
	}
}

func TestServicePatchRejectsStaleVersion(t *testing.T) {
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"ws-test": {ID: "ws-test", Version: 3, Workdir: "/tmp/ws-test", CreatedAt: now, UpdatedAt: now},
		},
		repo: repo,
	}
	aiProvider := "ai-provider-new"
	if _, err := svc.Patch("ws-test", 2, Patch{DefaultAIProvider: &aiProvider}); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("Patch(stale) error = %v, want ErrVersionConflict", err)
	}
	if got, _ := svc.Get("ws-test"); got.DefaultAIProvider != "" || got.Version != 3 {
		t.Fatalf("stale patch mutated workspace: %+v", got)
	}
}

func TestClearAIProviderDefaults_PersistsAndKeepsUnrelatedDefaults(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	repo := &fakeWorkspaceRepo{}
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"match": {
				ID:                "match",
				Workdir:           filepath.Join(root, "workspaces", "match"),
				DefaultAIProvider: "ai-provider-deleted",
				DefaultModel:      "model-deleted",
				CreatedAt:         now,
				UpdatedAt:         now,
			},
			"other": {
				ID:                "other",
				Workdir:           filepath.Join(root, "workspaces", "other"),
				DefaultAIProvider: "ai-provider-kept",
				DefaultModel:      "model-kept",
				CreatedAt:         now,
				UpdatedAt:         now,
			},
		},
		repo: repo,
	}

	if err := svc.ClearAIProviderDefaults("ai-provider-deleted"); err != nil {
		t.Fatalf("ClearAIProviderDefaults() error = %v", err)
	}

	if got := svc.workspaces["match"]; got.DefaultAIProvider != "" || got.DefaultModel != "" {
		t.Fatalf("matched prefs = (%q, %q), want empty", got.DefaultAIProvider, got.DefaultModel)
	}
	if got := svc.workspaces["other"]; got.DefaultAIProvider != "ai-provider-kept" || got.DefaultModel != "model-kept" {
		t.Fatalf("unrelated prefs = (%q, %q), want kept", got.DefaultAIProvider, got.DefaultModel)
	}
	stored := repo.stored["match"]
	if stored == nil {
		t.Fatalf("matched workspace not saved")
	}
	if stored.DefaultAIProvider != "" || stored.DefaultModel != "" {
		t.Fatalf("stored matched prefs = (%q, %q), want empty", stored.DefaultAIProvider, stored.DefaultModel)
	}
	if _, saved := repo.stored["other"]; saved {
		t.Fatalf("unrelated workspace was unexpectedly saved")
	}
}

func TestTrustedFileWorkspaceRoots_FiltersInvalidWorkdirs(t *testing.T) {
	root := t.TempDir()
	t.Setenv("LOCAL_MEMORY", root)
	t.Setenv("HOME", filepath.Join(root, "home"))

	good := filepath.Join(root, "workspaces", "ws-good")
	bad := filepath.Join(t.TempDir(), "elsewhere")
	svc := &serviceImpl{
		workspaces: map[string]*model.Workspace{
			"good":  {ID: "good", Workdir: good},
			"bad":   {ID: "bad", Workdir: bad},
			"empty": {ID: "empty", Workdir: ""},
		},
		repo: &fakeWorkspaceRepo{},
	}
	roots := svc.TrustedFileWorkspaceRoots()
	if len(roots) != 2 {
		t.Fatalf("TrustedFileWorkspaceRoots() len = %d, want 2 (%v)", len(roots), roots)
	}
	if roots[0] != good || roots[1] != bad {
		t.Fatalf("TrustedFileWorkspaceRoots() = %v, want [%q %q]", roots, good, bad)
	}
}
