package agent

import (
	"context"
	"errors"
	"testing"

	"github.com/fanlv/quartet/backend/types/model"
)

func TestServiceCreateValidatesWorkdir(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())
	svc, err := NewService(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	title, badPath := "Project Agent", "relative/path"
	if _, err := svc.Create(model.AgentSettingsRequest{Title: &title, Workdir: &badPath}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Create with relative directory: %v", err)
	}
	workdir := t.TempDir()
	entry, err := svc.Create(model.AgentSettingsRequest{Title: &title, Workdir: &workdir})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := svc.Get(entry.Config.ID); err != nil || got.Directory.Workdir != workdir {
		t.Fatalf("load saved directory: %q, %v", got.Directory.Workdir, err)
	}
}

func TestServiceUpdateChecksVersionsAndPersistsDefaults(t *testing.T) {
	t.Setenv("LOCAL_MEMORY", t.TempDir())
	ctx := context.Background()
	svc, err := NewService(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	title, provider, modelID := "Project Agent", "provider-a", "model-a"
	entry, err := svc.Create(model.AgentSettingsRequest{Title: &title, DefaultAIProvider: &provider, DefaultModel: &modelID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Update(entry.Config.ID, model.AgentSettingsRequest{ExpectedVersion: entry.Summary().Version + 1}); !errors.Is(err, ErrConflict) {
		t.Fatalf("update with stale version: %v", err)
	}
	if saved, err := svc.Get(entry.Config.ID); err != nil || saved.Config.DefaultAIProvider != provider || saved.Config.DefaultModel != modelID {
		t.Fatalf("load saved defaults: %+v, %v", saved.Config, err)
	}
	empty := ""
	if _, err := svc.Update(entry.Config.ID, model.AgentSettingsRequest{
		ExpectedVersion: entry.Summary().Version, DefaultAIProvider: &empty, DefaultModel: &empty,
	}); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewService(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if saved, err := restarted.Get(entry.Config.ID); err != nil || saved.Config.DefaultAIProvider != "" || saved.Config.DefaultModel != "" {
		t.Fatalf("load cleared defaults after restart: %+v, %v", saved.Config, err)
	}
}
