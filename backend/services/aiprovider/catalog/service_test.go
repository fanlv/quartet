package catalog

import (
	"context"
	"testing"

	"github.com/fanlv/quartet/backend/types/model"
)

type memoryCatalogRepo struct {
	snapshot *model.AIProviderCatalogSnapshot
}

func (r *memoryCatalogRepo) Load(context.Context) (*model.AIProviderCatalogSnapshot, error) {
	return &model.AIProviderCatalogSnapshot{
		Version:          r.snapshot.Version,
		AIProviders:      cloneCustomAIProviders(r.snapshot.AIProviders),
		BuiltinRevisions: cloneBuiltinRevisionMap(r.snapshot.BuiltinRevisions),
	}, nil
}

func (r *memoryCatalogRepo) Save(_ context.Context, snapshot *model.AIProviderCatalogSnapshot) error {
	r.snapshot = &model.AIProviderCatalogSnapshot{
		Version:          snapshot.Version,
		AIProviders:      cloneCustomAIProviders(snapshot.AIProviders),
		BuiltinRevisions: cloneBuiltinRevisionMap(snapshot.BuiltinRevisions),
	}
	return nil
}

func TestReconcileBuiltinRevisionsRetainsOlderDefinition(t *testing.T) {
	builtin, found := FindBuiltinByID("codex")
	if !found {
		t.Fatal("codex built-in is missing")
	}
	oldDefinition := model.AIProviderRuntimeDefinition{
		Bin:        builtin.Bin,
		ACPProgram: "legacy-codex-acp",
		ACPArgs:    []string{"serve"},
	}
	oldRevision := RevisionForDefinition(oldDefinition)
	repo := &memoryCatalogRepo{snapshot: &model.AIProviderCatalogSnapshot{
		Version:     model.AIProviderCatalogVersion,
		AIProviders: []model.CustomAIProvider{},
		BuiltinRevisions: map[string][]model.AIProviderRuntimeRevision{
			builtin.AIProviderID: {{
				Revision:   oldRevision,
				Definition: oldDefinition,
			}},
		},
	}}
	service := &Service{repo: repo}

	if err := service.reconcileBuiltinRevisions(context.Background()); err != nil {
		t.Fatalf("reconcileBuiltinRevisions failed: %v", err)
	}
	binding, resolved, err := service.ResolveBinding(context.Background(), builtin.AIProviderID, oldRevision)
	if err != nil {
		t.Fatalf("ResolveBinding retained revision failed: %v", err)
	}
	if !resolved || binding.Definition.ACPProgram != oldDefinition.ACPProgram {
		t.Fatalf("retained binding = %+v resolved=%t", binding, resolved)
	}
	current := BindingForBuiltin(builtin)
	if current.Revision == oldRevision {
		t.Fatal("test old revision unexpectedly equals current revision")
	}
	revisions, err := service.BuiltinRevisions(context.Background(), builtin.AIProviderID)
	if err != nil {
		t.Fatalf("BuiltinRevisions failed: %v", err)
	}
	seenOld, seenCurrent := false, false
	for _, revision := range revisions {
		seenOld = seenOld || revision.Revision == oldRevision
		seenCurrent = seenCurrent || revision.Revision == current.Revision
	}
	if !seenOld || !seenCurrent {
		t.Fatalf("revisions did not retain old and current definitions: %+v", revisions)
	}
}
