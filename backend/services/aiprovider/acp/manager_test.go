package acp

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/fanlv/quartet/backend/services/aiprovider/internal/sessioncache"
)

// newTestACPService builds an acpService backed by an unbounded cache and a
// fake AI Provider factory, so GetOrCreate can be exercised without spawning a real
// ACP subprocess.
func newTestACPService(factory newAIProviderFunc) *acpService {
	return &acpService{
		cache:         sessioncache.New[*ACPAIProvider](0),
		newAIProvider: factory,
	}
}

// happyFactory honours the requested construction inputs, like production
// NewACPAIProvider does when it is the singleflight leader.
func happyFactory(_ context.Context, _ SessionStore, _, aiProviderType, workdir, _, _ string) (*ACPAIProvider, error) {
	return &ACPAIProvider{aiProviderType: aiProviderType, workdir: workdir}, nil
}

// Happy path: cache miss, create honours the requested aiProviderType/workdir,
// lease is handed back.
func TestGetOrCreate_CreateHonoursRequestedInputs(t *testing.T) {
	svc := newTestACPService(happyFactory)

	lease, err := svc.GetOrCreate(context.Background(), nil, "ws", "job", "sess", "test-acp", "/wd")
	if err != nil {
		t.Fatalf("GetOrCreate failed: %v", err)
	}
	defer lease.Release()
	if lease.Value.RequiresRebuild("test-acp", "/wd") {
		t.Error("freshly created AI Provider must not require rebuild for the inputs it was created with")
	}
}

// Pre-create path contract (already correct today, locked in so the fix keeps
// it symmetric): a cached AI Provider whose construction inputs no longer match AND
// that is mid-Run must surface ErrACPAIProviderBusyRebuildRequired, never the stale
// AI Provider.
func TestGetOrCreate_PreCreateStaleRunningAIProviderReturnsBusyError(t *testing.T) {
	svc := newTestACPService(happyFactory)

	lease, err := svc.GetOrCreate(context.Background(), nil, "ws", "job", "sess", "old", "/old")
	if err != nil {
		t.Fatalf("seed GetOrCreate failed: %v", err)
	}
	lease.Value.running.Store(1) // simulate an in-flight Run on the cached AI Provider
	lease.Release()

	_, err = svc.GetOrCreate(context.Background(), nil, "ws", "job", "sess", "new", "/new")
	if !errors.Is(err, ErrACPAIProviderBusyRebuildRequired) {
		t.Fatalf("expected ErrACPAIProviderBusyRebuildRequired, got err=%v", err)
	}
}

// BUG PROOF 1: sessioncache.GetOrCreate dedups concurrent creators via
// singleflight — every waiter for the same key shares ONE created AI Provider. When
// the singleflight leader raced in with different construction inputs (a
// concurrent config switch / message send with another aiProviderType or workdir),
// the AI Provider handed to this caller does not match its requested inputs. If that
// shared AI Provider is already mid-Run, the pre-create check's contract says the
// caller must get ErrACPAIProviderBusyRebuildRequired.
//
// The factory below simulates exactly that hand-off: it returns an AI Provider built
// with STALE inputs that is already running (the leader started its Run in the
// window between create and this caller's re-check).
//
// The buggy post-create check `RequiresRebuild && !IsRunning → rebuild`
// silently falls through when the stale AI Provider IS running and hands it to the
// caller — subsequent Run() then dispatches prompts to the wrong aiProviderType /
// workdir subprocess, the exact failure ErrACPAIProviderBusyRebuildRequired was
// introduced to prevent.
func TestGetOrCreate_PostCreateStaleRunningAIProviderMustNotBeReturned(t *testing.T) {
	svc := newTestACPService(func(_ context.Context, _ SessionStore, _, _, _, _, _ string) (*ACPAIProvider, error) {
		a := &ACPAIProvider{aiProviderType: "stale", workdir: "/stale"}
		a.running.Store(1) // handed out mid-Run, as a shared singleflight result can be
		return a, nil
	})

	lease, err := svc.GetOrCreate(context.Background(), nil, "ws", "job", "sess", "new", "/new")
	if lease != nil {
		defer lease.Release()
	}
	if !errors.Is(err, ErrACPAIProviderBusyRebuildRequired) {
		t.Fatalf("expected ErrACPAIProviderBusyRebuildRequired for a stale mid-Run AI Provider from a shared flight, got err=%v lease=%+v", err, lease)
	}
}

// BUG PROOF 2: the post-create rebuild retries once, but the retried create
// goes through the same race-prone singleflight and its result was never
// re-checked. A second stale winner (or any create that again produces
// mismatched inputs) is handed back as if it were valid.
//
// The factory below always produces an AI Provider with mismatched inputs (and
// counts invocations), simulating consecutive singleflight wins by racing
// callers with stale parameters. The caller must surface an error instead of
// receiving the stale AI Provider.
func TestGetOrCreate_RetryResultStillStaleMustNotBeReturned(t *testing.T) {
	var calls atomic.Int64
	svc := newTestACPService(func(_ context.Context, _ SessionStore, _, _, _, _, _ string) (*ACPAIProvider, error) {
		calls.Add(1)
		return &ACPAIProvider{aiProviderType: "stale", workdir: "/stale"}, nil
	})

	lease, err := svc.GetOrCreate(context.Background(), nil, "ws", "job", "sess", "new", "/new")
	if lease != nil {
		defer lease.Release()
	}
	if err == nil {
		t.Fatalf("expected an error when the retried create still yields a mismatched AI Provider, got a live lease for aiProviderType=%q workdir=%q (factory calls=%d)",
			lease.Value.aiProviderType, lease.Value.workdir, calls.Load())
	}
	if calls.Load() < 2 {
		t.Fatalf("expected the rebuild retry to invoke the factory at least twice, got %d", calls.Load())
	}
	if errors.Is(err, ErrACPAIProviderBusyRebuildRequired) {
		t.Fatalf("non-running stale AI Provider after retry should be a rebuild-non-convergence error, not the busy signal: %v", err)
	}
	if !strings.Contains(err.Error(), "did not converge") {
		t.Fatalf("error should explain the rebuild did not converge, got: %v", err)
	}
}
