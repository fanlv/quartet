package acp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/services/aiprovider/chatctx"
	"github.com/fanlv/quartet/backend/services/aiprovider/internal/sessioncache"
	"github.com/fanlv/quartet/backend/services/aiprovider/round"
	"github.com/fanlv/quartet/backend/types/chatmessage"
	"github.com/fanlv/quartet/backend/types/consts"
	"github.com/fanlv/quartet/backend/types/model"
)

const defaultMaxACPAIProviders = 64

// ErrACPAIProviderCapacityExceeded is returned when the in-memory ACP AI Provider cache
// is at capacity and there is no idle AI Provider to evict. Wraps the shared
// sentinel so existing `errors.Is(err, ErrACPAIProviderCapacityExceeded)`
// sites continue to match.
var ErrACPAIProviderCapacityExceeded = fmt.Errorf("acp %w", sessioncache.ErrCapacityExceeded)

// ErrACPAIProviderBusyRebuildRequired is returned when a fresh request asks for
// an ACP AI Provider whose construction inputs (aiProviderType / workdir) differ from a
// cached AI Provider that is currently mid-Run. Those inputs are baked into the
// subprocess + tracked-conn at NewACPAIProvider() time and cannot be hot-swapped,
// so silently returning the stale instance would dispatch to the wrong
// subprocess. The session-level Run gate normally prevents concurrent Runs in
// the happy path; surface a typed error here for the rare collision instead
// of silently using a stale AI Provider.
var ErrACPAIProviderBusyRebuildRequired = errors.New("acp AI Provider rebuild required but a Run is in flight; retry after the previous Run completes")

// Lease is a borrowed reference to a cached *ACPAIProvider. Callers obtain
// one from GetOrCreate / Get and MUST Release it (via `defer
// lease.Release()`) when the operation that needs the aiProvider is done.
// While outstanding, the cache will not Close() the AI Provider under the
// caller, even if eviction or Delete is triggered concurrently.
type Lease = sessioncache.Lease[*ACPAIProvider]

// ACPService manages ACPAIProvider instances per session.
type ACPService interface {
	GetOrCreate(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir string) (*Lease, error)
	Get(wsID, jobID, sessionID string) (*Lease, bool)
	Delete(wsID, jobID, sessionID string)
	DeleteByAIProvider(aiProviderID string) int
	DeleteByAIProviderIdentifiers(identifiers []string) int
	// PersistPendingMessages records user input when AI Provider construction fails
	// before ACPAIProvider.Run gets a chance to call ChatContextManager.BeginRun.
	// Messages already tagged as pre-persisted are not appended twice.
	PersistPendingMessages(ctx context.Context, store SessionStore, wsID, jobID, sessionID string, messages []*chatmessage.Message) error

	// SetModel / SetMode / SetThoughtLevel apply a live config switch on the
	// session's ACP AI Provider and return the refreshed selector lists. They
	// get-or-create the AI Provider, apply the switch, and release the lease.
	SetModel(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, modelID string) (*model.ACPConfigState, error)
	SetMode(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, mode string) (*model.ACPConfigState, error)
	SetThoughtLevel(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, thoughtLevel string) (*model.ACPConfigState, error)
}

// newAIProviderFunc matches NewACPAIProvider's signature. It is a field on acpService
// (rather than a direct call) so tests can substitute a fake instead of
// spawning a real ACP subprocess — the same injection pattern as
// serviceImpl.newJobRepo / newSessionRepo in backend/services/job.
type newAIProviderFunc func(ctx context.Context, store SessionStore, sessionID, aiProviderType, workdir, jobID, wsID string) (*ACPAIProvider, error)

type acpService struct {
	cache         *sessioncache.Cache[*ACPAIProvider]
	newAIProvider newAIProviderFunc
}

func NewACPService() ACPService {
	envKey := consts.EnvKeyMaxACPAIProviders
	if _, ok := os.LookupEnv(envKey); !ok {
		envKey = "QUARTET_MAX_ACP_AGENTS"
	}
	cache := sessioncache.New[*ACPAIProvider](sessioncache.EnvInt(envKey, defaultMaxACPAIProviders))
	// Preserve the old Infof on reuse so ops can still correlate a
	// follow-up Run with the specific acpSession it attached to. Uses
	// the locked SessionID() getter — reading a.acpSession directly
	// would race with the writers in reconnectIfNeeded / restoreACPSession.
	cache = cache.WithReuseLog(func(key string, a *ACPAIProvider) {
		logger.Infof(context.Background(),
			"[ACPService] reuse ACP AI Provider, key=%s acpSession=%s",
			key, a.SessionID())
	})
	return &acpService{cache: cache, newAIProvider: NewACPAIProvider}
}

// aiProviderCacheKey composes the cache key from the full identity tuple
// (workspace, job, session). Using sessionID alone here used to allow
// two different jobs that happened to mint the same microsecond-precision
// sessionID to alias to one another's cached AI Provider — including the wrong
// ChatContextRepo and ACP subprocess.
func aiProviderCacheKey(wsID, jobID, sessionID string) string {
	return wsID + "/" + jobID + "/" + sessionID
}

func (s *acpService) GetOrCreate(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir string) (*Lease, error) {
	key := aiProviderCacheKey(wsID, jobID, sessionID)

	// aiProviderType / workdir are baked into the subprocess + tracked-conn at
	// construction and cannot be hot-swapped. If the cached AI Provider's
	// construction inputs no longer match, returning it would dispatch to
	// the wrong subprocess. Mid-Run mismatch surfaces a typed error rather
	// than silently reusing the stale AI Provider — closing under an in-flight Run
	// would surface as an opaque "client closed" error. The session-level
	// Run gate already keeps Runs serial per session in the normal path, so
	// the mid-Run mismatch path is rare.
	if existing, ok := s.cache.Get(key); ok {
		if existing.Value.RequiresRebuild(aiProviderType, workdir) {
			if existing.Value.IsRunning() {
				logger.Warnf(ctx, "[ACPService] rebuild required but AI Provider is mid-Run, refusing stale reuse: key=%s type=%s workdir=%s", key, aiProviderType, workdir)
				existing.Release()
				return nil, ErrACPAIProviderBusyRebuildRequired
			}
			logger.Infof(ctx, "[ACPService] rebuild required, dropping cached AI Provider: key=%s type=%s workdir=%s", key, aiProviderType, workdir)
			// Drop our lease before deleting so the cache can close the
			// stale entry promptly (Delete defers close until refs hit 0).
			existing.Release()
			s.cache.Delete(key)
		} else {
			return existing, nil
		}
	}

	// The singleflight inside cache.GetOrCreate shares ONE create across all
	// concurrent waiters for the key, so the lease handed back may carry an
	// AI Provider built with a racing caller's aiProviderType/workdir. Re-check the
	// handed-out AI Provider after EVERY create (including the rebuild retry) and
	// never return one whose construction inputs don't match this call —
	// Run() on such an AI Provider would dispatch prompts to the wrong subprocess.
	var lease *Lease
	for attempt := 0; ; attempt++ {
		var err error
		lease, err = s.cache.GetOrCreate(ctx, key, func(createCtx context.Context) (*ACPAIProvider, error) {
			logger.Infof(createCtx, "[ACPService] create ACP AI Provider, key=%s", key)
			return s.newAIProvider(createCtx, store, sessionID, aiProviderType, workdir, jobID, wsID)
		})
		if err != nil {
			if errors.Is(err, sessioncache.ErrCapacityExceeded) {
				return nil, fmt.Errorf("%w", ErrACPAIProviderCapacityExceeded)
			}
			return nil, err
		}
		if !lease.Value.RequiresRebuild(aiProviderType, workdir) {
			return lease, nil
		}
		if lease.Value.IsRunning() {
			// Same contract as the pre-create check above: a mid-Run AI Provider
			// cannot be swapped out, and silently returning the stale AI Provider
			// would dispatch to the wrong subprocess.
			logger.Warnf(ctx, "[ACPService] AI Provider from shared create is mid-Run with mismatched inputs, refusing stale reuse: key=%s type=%s workdir=%s", key, aiProviderType, workdir)
			lease.Release()
			return nil, ErrACPAIProviderBusyRebuildRequired
		}
		logger.Infof(ctx, "[ACPService] rebuild required after create (attempt=%d), rebuilding: key=%s type=%s workdir=%s", attempt, key, aiProviderType, workdir)
		// Drop our lease before deleting so the cache can close the stale
		// entry promptly (Delete defers close until refs hit 0).
		lease.Release()
		s.cache.Delete(key)
		if attempt >= 1 {
			// Two creates in a row came back with mismatched inputs — the
			// rebuild keeps losing the singleflight race. Fail loudly
			// instead of looping forever or handing out a stale AI Provider.
			return nil, fmt.Errorf("acp AI Provider rebuild did not converge: key=%s type=%s workdir=%s", key, aiProviderType, workdir)
		}
	}
}

func (s *acpService) Get(wsID, jobID, sessionID string) (*Lease, bool) {
	return s.cache.Get(aiProviderCacheKey(wsID, jobID, sessionID))
}

func (s *acpService) Delete(wsID, jobID, sessionID string) {
	s.cache.Delete(aiProviderCacheKey(wsID, jobID, sessionID))
}

func (s *acpService) DeleteByAIProvider(aiProviderID string) int {
	return s.DeleteByAIProviderIdentifiers([]string{aiProviderID})
}

func (s *acpService) DeleteByAIProviderIdentifiers(identifiers []string) int {
	exact := make(map[string]bool, len(identifiers))
	var prefixes []string
	for _, identifier := range identifiers {
		identifier = strings.TrimSpace(identifier)
		if identifier == "" {
			continue
		}
		exact[identifier] = true
		prefixes = append(prefixes, identifier+"@")
	}
	if len(exact) == 0 {
		return 0
	}
	return s.cache.DeleteWhere(func(_ string, aiProvider *ACPAIProvider) bool {
		if aiProvider == nil {
			return false
		}
		if exact[aiProvider.aiProviderType] {
			return true
		}
		for _, prefix := range prefixes {
			if strings.HasPrefix(aiProvider.aiProviderType, prefix) {
				return true
			}
		}
		return false
	})
}

func (s *acpService) PersistPendingMessages(ctx context.Context, store SessionStore, wsID, jobID, sessionID string, messages []*chatmessage.Message) error {
	if len(messages) == 0 {
		return nil
	}
	repo, err := repository.NewChatContextRepo(wsID, jobID, sessionID)
	if err != nil {
		return fmt.Errorf("create chat context repo: %w", err)
	}
	ctxMgr := chatctx.New(repo, store, sessionID)
	persistCtx, cancel := round.PersistContext(ctx)
	defer cancel()
	if _, err := ctxMgr.BeginRun(persistCtx, messages...); err != nil {
		return fmt.Errorf("persist pending ACP user messages: %w", err)
	}
	return nil
}

func (s *acpService) SetModel(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, modelID string) (*model.ACPConfigState, error) {
	lease, err := s.GetOrCreate(ctx, store, wsID, jobID, sessionID, aiProviderType, workdir)
	if err != nil {
		return nil, err
	}
	defer lease.Release()
	return lease.Value.SetModel(ctx, modelID)
}

func (s *acpService) SetMode(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, mode string) (*model.ACPConfigState, error) {
	lease, err := s.GetOrCreate(ctx, store, wsID, jobID, sessionID, aiProviderType, workdir)
	if err != nil {
		return nil, err
	}
	defer lease.Release()
	return lease.Value.SetMode(ctx, mode)
}

func (s *acpService) SetThoughtLevel(ctx context.Context, store SessionStore, wsID, jobID, sessionID, aiProviderType, workdir, thoughtLevel string) (*model.ACPConfigState, error) {
	lease, err := s.GetOrCreate(ctx, store, wsID, jobID, sessionID, aiProviderType, workdir)
	if err != nil {
		return nil, err
	}
	defer lease.Release()
	return lease.Value.SetThoughtLevel(ctx, thoughtLevel)
}
