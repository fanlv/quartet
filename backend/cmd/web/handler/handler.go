package handler

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fanlv/quartet/backend/pkg/logger"
	"github.com/fanlv/quartet/backend/pkg/messaging"
	larklisten "github.com/fanlv/quartet/backend/pkg/messaging/lark"
	wechatlisten "github.com/fanlv/quartet/backend/pkg/messaging/wechat"
	"github.com/fanlv/quartet/backend/pkg/messaging/wechat/ilink"
	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/services/agent"
	"github.com/fanlv/quartet/backend/services/aiprovider/acp"
	"github.com/fanlv/quartet/backend/services/aiprovider/authentication"
	"github.com/fanlv/quartet/backend/services/aiprovider/catalog"
	"github.com/fanlv/quartet/backend/services/aiprovider/codexaccounts"
	"github.com/fanlv/quartet/backend/services/aiprovider/probe"
	"github.com/fanlv/quartet/backend/services/aiprovider/usage"
	aiProviderversion "github.com/fanlv/quartet/backend/services/aiprovider/versioncheck"
	"github.com/fanlv/quartet/backend/services/aiproviderproxy"
	"github.com/fanlv/quartet/backend/services/auth"
	"github.com/fanlv/quartet/backend/services/config"
	"github.com/fanlv/quartet/backend/services/fileshare"
	"github.com/fanlv/quartet/backend/services/graph"
	imservice "github.com/fanlv/quartet/backend/services/im"
	"github.com/fanlv/quartet/backend/services/job"
	"github.com/fanlv/quartet/backend/services/messagepreset"
	"github.com/fanlv/quartet/backend/services/prompt"
	"github.com/fanlv/quartet/backend/services/schedule"
	"github.com/fanlv/quartet/backend/services/session"
	"github.com/fanlv/quartet/backend/services/skills"
	"github.com/fanlv/quartet/backend/services/storage"
	"github.com/fanlv/quartet/backend/services/systemstats"
	"github.com/fanlv/quartet/backend/services/taskpush"
	"github.com/fanlv/quartet/backend/services/terminal"
	"github.com/fanlv/quartet/backend/services/usagestats"
	"github.com/fanlv/quartet/backend/services/userinput"
	"github.com/fanlv/quartet/backend/services/wechatoutbox"
	"github.com/fanlv/quartet/backend/types/model"
)

// agentRootsProvider returns trusted agent workdirs that should be
// treated as additional allowlist roots for file RW endpoints.
//
// It is wired by NewHandler (from agent service state) but is also
// overridden by tests.
type agentRootsProviderFn func() []string

var agentRootsProvider atomic.Value // stores agentRootsProviderFn

func init() {
	agentRootsProvider.Store(agentRootsProviderFn(func() []string { return nil }))
}

func SetAgentRootsProvider(provider func() []string) {
	if provider == nil {
		provider = func() []string { return nil }
	}
	agentRootsProvider.Store(agentRootsProviderFn(provider))
}

func agentRoots() []string {
	fn, _ := agentRootsProvider.Load().(agentRootsProviderFn)
	if fn == nil {
		return nil
	}
	return fn()
}

type cachedAgentRoots struct {
	revision uint64
	roots    []string
}

// sessionEntry wraps a session.Service with a last-access timestamp
// so idle entries can be evicted to prevent unbounded memory growth.
// lastAccess uses atomic.Int64 (storing UnixNano) so it can be safely
// updated under RLock or even without any lock held on sessionMu.
type sessionEntry struct {
	svc        session.Service
	lastAccess atomic.Int64 // UnixNano
}

func newSessionEntry(svc session.Service) *sessionEntry {
	e := &sessionEntry{svc: svc}
	e.lastAccess.Store(time.Now().UnixNano())
	return e
}

func (e *sessionEntry) touch() {
	e.lastAccess.Store(time.Now().UnixNano())
}

func (e *sessionEntry) idleDuration() time.Duration {
	return time.Since(time.Unix(0, e.lastAccess.Load()))
}

type Handler struct {
	// rootCtx is derived from the process root ctx (signal-cancellable) and is
	// used as the parent for fire-and-forget goroutines launched from request
	// handlers. It must NOT be the per-request ctx (which is cancelled when
	// the response is sent) nor context.Background (which is never cancelled
	// and leaks long-running retries past shutdown).
	rootCtx                  context.Context
	sessionServices          map[string]*sessionEntry // jobID -> sessionEntry
	sessionMu                sync.RWMutex
	titleInFlight            sync.Map     // jobID -> struct{}, prevents concurrent title generation
	titleFailCount           atomic.Int32 // consecutive title-generation failures across all jobs (circuit breaker)
	titleOpenSince           atomic.Int64 // unix seconds when circuit opened; 0 means closed
	titleProbing             atomic.Bool  // CAS guard: only one goroutine may probe during half-open state
	graphStartMu             sync.Mutex
	graphStartLocks          map[string]*graphStartLock
	jobDeleteLocks           [64]sync.Mutex
	acpAIProviderService     acp.ACPService
	aiProviderCatalog        *catalog.Service
	aiProviderExecutions     *aiProviderExecutionGate
	aiProviderAuthentication *authentication.Service
	codexAccounts            *codexaccounts.Service
	settingsService          config.SettingsService
	aiProviderProxy          *aiproviderproxy.Service
	promptService            prompt.Service
	graphService             graph.Service
	jobService               job.Service
	messagePresetService     messagepreset.Service
	fileShareService         fileshare.Service
	recentDirsService        agent.RecentDirsService
	userInputService         userinput.Service
	transcriptStore          session.TranscriptStore
	agentService             agent.Catalog
	agents                   *agent.Service
	scheduleDefinitions      repository.ScheduleRepo
	timers                   *schedule.TimerManager
	usageStats               usagestats.Service
	systemStats              *systemstats.Service
	storage                  storage.Service
	storageTLSFiles          []model.StorageItem
	usageService             usage.Service
	aiProviderVersions       *aiProviderversion.Service
	acpProbeCache            *probe.CacheService
	skillsService            *skills.Service
	wechatOutbox             *wechatoutbox.Service
	taskPush                 *taskpush.Service
	authService              *auth.Service
	terminalService          terminal.Service

	// imGateway is shared across all IM platforms. It is initialized lazily
	// by ensureIMGateway so each StartLarkListener / StartWeiXinListener can
	// be called independently (e.g. directly from settings Restart paths).
	// A plain mutex is used instead of sync.Once so a transient failure
	// (e.g. disk-full while creating the mapping repo) doesn't permanently
	// disable IM — the next call retries.
	imGateway   *imGateway
	imGatewayMu sync.RWMutex

	larkManager   *larklisten.Manager
	wechatManager *wechatlisten.Manager
}

type graphStartLock struct {
	mu   sync.Mutex
	refs int
}

// lockGraphStart serializes retries carrying the same client-generated launch
// ID across Job creation and GraphRun binding. The per-key entry is removed as
// soon as the last waiter leaves, so arbitrary client IDs cannot grow memory.
func (h *Handler) lockGraphStart(clientMessageID string) func() {
	clientMessageID = strings.TrimSpace(clientMessageID)
	if clientMessageID == "" {
		return func() {}
	}
	h.graphStartMu.Lock()
	if h.graphStartLocks == nil {
		h.graphStartLocks = make(map[string]*graphStartLock)
	}
	entry := h.graphStartLocks[clientMessageID]
	if entry == nil {
		entry = &graphStartLock{}
		h.graphStartLocks[clientMessageID] = entry
	}
	entry.refs++
	h.graphStartMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		h.graphStartMu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(h.graphStartLocks, clientMessageID)
		}
		h.graphStartMu.Unlock()
	}
}

func NewHandler(ctx context.Context) (*Handler, error) {
	return newHandler(ctx, false)
}

// NewHandlerForStartupCheck constructs the startup-critical service graph but
// skips asynchronous discovery and reconciliation. The caller runs it against
// isolated storage, so checking a candidate cannot mutate live state.
func NewHandlerForStartupCheck(ctx context.Context) (*Handler, error) {
	return newHandler(ctx, true)
}

func newHandler(ctx context.Context, startupCheck bool) (*Handler, error) {
	aiProviderCatalog, err := catalog.NewService()
	if err != nil {
		return nil, err
	}
	agents, err := agent.NewService(ctx, func(ctx context.Context, id string) (string, error) {
		provider, found, err := aiProviderCatalog.Resolve(ctx, id)
		if err != nil {
			return "", err
		}
		if !found {
			return "", fmt.Errorf("unknown AI Provider %q", id)
		}
		return provider.AIProviderID, nil
	})
	if err != nil {
		return nil, fmt.Errorf("initialize Agents: %w", err)
	}
	mainAgentID, _ := agents.MainAgentID()
	if err := repository.MigrateAgentData(mainAgentID); err != nil {
		return nil, fmt.Errorf("migrate Agent data: %w", err)
	}
	authSvc, err := auth.NewService()
	if err != nil {
		return nil, fmt.Errorf("initialize auth service: %w", err)
	}

	// Trust each user-created agent's workdir as an additional file-
	// handler root. Without this, a agent whose workdir sits outside
	// LOCAL_MEMORY (e.g. a custom project directory) would get 403 when
	// the UI tries to open its file browser or AGENTS.md editor.
	//
	// File endpoints call this on every request, so we cache the derived
	// slice keyed on agentService.Revision() — the counter bumps on
	// any state change, so callers see agent mutations immediately
	// while steady-state traffic avoids a RLock + map iterate + sort on
	// each request.
	var rootsCache atomic.Pointer[cachedAgentRoots]
	SetAgentRootsProvider(func() []string {
		rev := agents.Revision()
		if snap := rootsCache.Load(); snap != nil && snap.revision == rev {
			return snap.roots
		}
		roots, err := agents.LocalRoots()
		if err != nil {
			logger.Error("[Agent] load authorized directories: %v", err)
		}
		// Store under the rev we read BEFORE List(): if a mutation races in
		// between, the cached snapshot may already be fresher than `rev`, but
		// never stale relative to it. The next caller reads the new revision,
		// sees a miss, and rebuilds — so the cache can at worst lag by one
		// observed mutation, which is what we want.
		rootsCache.Store(&cachedAgentRoots{revision: rev, roots: roots})
		return roots
	})

	ps, err := prompt.NewService()
	if err != nil {
		return nil, err
	}

	js, err := job.NewService()
	if err != nil {
		return nil, err
	}

	messagePresetSvc, err := messagepreset.NewService(agents)
	if err != nil {
		return nil, err
	}

	proxySvc := aiproviderproxy.New(ctx, !startupCheck)
	ss, err := config.NewSettingsService(proxySvc.EnvAddress)
	if err != nil {
		return nil, err
	}
	acp.InitEnvProvider(ss.GetACPEnvVars)

	gs, err := graph.NewService()
	if err != nil {
		return nil, err
	}
	gs.SetAgentService(agents)

	recentDirs, err := agent.NewRecentDirsService()
	if err != nil {
		return nil, err
	}

	scheduleDefinitions, err := repository.NewScheduleRepo()
	if err != nil {
		return nil, fmt.Errorf("init schedule repo failed: %w", err)
	}

	// Install flows run with the AI Provider's configured ACP environment, so an
	// AI Provider that needs a proxy to reach its own vendor can be installed,
	// upgraded and removed with the same settings its runtime uses.
	acpProbeCache, err := probe.NewCacheService(ss.GetACPEnvVars)
	if err != nil {
		return nil, err
	}

	usageStats, err := usagestats.NewService(ctx, func(agentID string) string {
		ws, ok := agents.Find(agentID)
		if !ok || ws == nil {
			return ""
		}
		return ws.Title
	})
	if err != nil {
		return nil, err
	}
	if err := usageStats.BackfillAgentNames(ctx); err != nil {
		logger.Warnf(ctx, "[usagestats] backfill agent names failed: %v", err)
	}

	var skillsSvc *skills.Service
	if !startupCheck {
		skillsSvc = skills.NewService(ctx)
	}
	h := &Handler{
		rootCtx:              ctx,
		sessionServices:      make(map[string]*sessionEntry),
		acpAIProviderService: acp.NewACPService(),
		aiProviderCatalog:    aiProviderCatalog,
		aiProviderExecutions: newAIProviderExecutionGate(),
		settingsService:      ss,
		aiProviderProxy:      proxySvc,
		promptService:        ps,
		graphService:         gs,
		jobService:           js,
		messagePresetService: messagePresetSvc,
		fileShareService:     fileshare.NewService(),
		recentDirsService:    recentDirs,
		userInputService:     userinput.NewService(),
		transcriptStore:      session.NewTranscriptStore(),
		agentService:         agents,
		agents:               agents,
		scheduleDefinitions:  scheduleDefinitions,
		usageStats:           usageStats,
		systemStats:          systemstats.NewService(ctx),
		usageService:         usage.NewService(ss, aiProviderCatalog),
		aiProviderVersions:   aiProviderversion.NewService(aiProviderCatalog, ss.GetACPEnvVars),
		acpProbeCache:        acpProbeCache,
		skillsService:        skillsSvc,
		authService:          authSvc,
	}
	h.aiProviderAuthentication = authentication.NewService(ctx, aiProviderCatalog, ss, acpProbeCache, h.aiProviderExecutions.acquireExecution)
	h.codexAccounts, err = codexaccounts.NewService(codexaccounts.Options{
		Root:        ctx,
		Environment: func() map[string]string { return ss.GetACPEnvVars("codex") },
		Acquire:     h.acquireCodexAccountUpdate,
		Invalidate:  h.invalidateCodexAccount,
	})
	if err != nil {
		return nil, err
	}
	if !startupCheck {
		if err := h.codexAccounts.Initialize(ctx); err != nil {
			logger.Errorf(ctx, "[codex.accounts] recover interrupted account switch: %v", err)
		}
	}
	wechatOutbox, err := wechatoutbox.NewService(func() messaging.Replier {
		h.imGatewayMu.RLock()
		gateway := h.imGateway
		h.imGatewayMu.RUnlock()
		if gateway == nil {
			return nil
		}
		return gateway.replier(messaging.PlatformWeChat)
	})
	if err != nil {
		return nil, err
	}
	h.wechatOutbox = wechatOutbox

	// Wire usage-stats sink into the job service so every step finalize
	// position records counts, durations and tokens. Without this, the
	// SDK is constructed but never receives any snapshots.
	js.SetUsageRecorder(h.usageStats)
	gs.SetUsageRecorder(h.usageStats)

	// Wire the global default end-hook getter into both engines: a graph
	// workflow fires it at an End node set to "default", and the job service
	// fires it after every interactive round. Read at hook time so editing the
	// script in Settings takes effect on the next hook (a pure side-effect, so no
	// replay-snapshot freezing is needed).
	//
	// The job side additionally carries the "only notify when nobody is watching
	// this Job live" switch — an interactive-only rule, so the graph side keeps
	// the plain script getter.
	endHookScript := func() string {
		s, err := h.settingsService.GetSettings()
		if err != nil || s == nil {
			return ""
		}
		return s.EndHookScript
	}
	gs.SetEndHookScriptProvider(endHookScript)
	js.SetEndHookPolicyProvider(func() job.EndHookPolicy {
		s, err := h.settingsService.GetSettings()
		if err != nil || s == nil {
			return job.EndHookPolicy{}
		}
		return job.EndHookPolicy{
			Script:          s.EndHookScript,
			SkipWhenWatched: s.EndHookSkipsWatchedJob(),
		}
	})

	// A graph run's scheduler goroutine does not survive a process restart, so on
	// boot any run still persisted as in-flight is an orphan. Wire the persistent
	// job-state sink and reconcile those runs to `recovering` (resumable) so they
	// show a Resume affordance instead of a phantom "运行中", and so an interactive
	// chat into a finished node session cannot collide with a dead scheduler.
	gs.SetJobStateSink(js)
	if !startupCheck {
		h.taskPush = taskpush.NewService(func(sessionHash, userID string) (bool, error) {
			return authSvc.SessionHasPermission(sessionHash, userID, auth.PermissionJobRead)
		}, func(jobID string) (string, bool) {
			j, exists := js.Get(jobID)
			if !exists || j.Deleted {
				return "", false
			}
			return j.Title, true
		})
		setTaskPushKeyPaths(h.taskPush.KeyFiles())
		js.SetTaskPushSink(h.taskPush.Observe)
		gs.SetTaskPushSink(h.taskPush.Observe)
		if h.taskPush.Available() {
			for _, j := range js.List() {
				for _, result := range j.TaskPushResults {
					h.taskPush.Observe(result)
				}
			}
		}
	}
	reconcileInterruptedGraphRuns(ctx, gs, js)

	// Session services are created on demand via getOrCreateSessionService
	// (and recreated on miss via reloadSessionByID). Preloading every job's
	// session.Service at startup would force a full scan of every job's
	// session metadata directory just to populate a cache that the idle
	// evictor would clear an hour later for jobs that never get accessed.
	// Functionality does not depend on the cache being warm — the lookup
	// path scans jobService.List() / job.SessionIDs to locate the owner job
	// and reloads the service from disk on first access.
	if !startupCheck {
		if err := h.reconcileOrphanedAIProviderSettings(ctx); err != nil {
			return nil, err
		}

		if err := h.acpProbeCache.Warmup(ctx); err != nil {
			return nil, err
		}
		h.reconcileDeletingAIProviders(ctx)
		if err := h.pruneUnreferencedAIProviderRevisions(ctx); err != nil {
			logger.Warnf(ctx, "[AI Provider.catalog] skip custom revision pruning: %v", err)
		}
		h.refreshCustomAIProviderValidations(ctx)
	}
	if queueService, ok := js.(job.MessageQueueService); ok {
		queueService.SetMessageQueueDispatcher(h.prepareQueuedJobDispatch)
	}

	// Register job completion callback to update schedule status and release resources.
	js.SetOnJobDone(func(j *model.Job) {
		// Release AI Provider resources for finished/stopped/failed jobs
		// to prevent unbounded memory growth from accumulated sessions.
		h.releaseJobAIProviders(j)
	})

	// Start periodic eviction of idle session service entries. The goroutine
	// exits when the root ctx is cancelled (i.e. during shutdown).
	if !startupCheck {
		go h.evictIdleSessionServices(h.rootCtx)
		go h.taskPush.Run(h.rootCtx)
	}

	return h, nil
}

// reconcileInterruptedGraphRuns repairs graph runs orphaned by a crash/restart.
// Called once at startup after the job service has loaded all jobs: a graph run's
// scheduler goroutine cannot survive a restart, so any run still persisted as
// in-flight is reconciled to `recovering` (resumable) with its bound Job set to a
// non-running status. Per-run repairs are logged by the graph service; this only
// drives the scan over the loaded graph jobs.
func reconcileInterruptedGraphRuns(ctx context.Context, gs graph.Service, js job.Service) {
	scanned := 0
	for _, j := range js.List() {
		if j.Mode != model.JobModeGraph || j.GraphRunID == "" {
			continue
		}
		scanned++
		if err := gs.RegisterRunLocation(ctx, j.GraphRunID, j.AgentID, j.ID); err != nil {
			logger.Warnf(ctx, "[graph] register run for startup recovery: jobId=%s runId=%s err=%v", j.ID, j.GraphRunID, err)
			continue
		}
		if err := gs.ReconcileInterruptedRun(ctx, j.GraphRunID); err != nil {
			logger.Warnf(ctx, "[graph] startup reconcile failed: jobId=%s runId=%s err=%v", j.ID, j.GraphRunID, err)
		}
	}
	logger.Infof(ctx, "[graph] startup reconcile scan done: graphJobs=%d", scanned)
}

// GetJobService returns the handler's job service for use during shutdown.
func (h *Handler) GetJobService() job.Service {
	return h.jobService
}

// GetAuthService exposes authentication state to route middleware and health.
func (h *Handler) GetAuthService() *auth.Service {
	return h.authService
}

// GetUsageStats exposes the usage-stats service so the main shutdown path
// can flush pending writes before exit and any future feature can read
// without going through the Handler.
func (h *Handler) GetUsageStats() usagestats.Service {
	return h.usageStats
}

// ensureIMGateway lazily builds the shared imGateway. Called by both
// StartLarkListener and StartWeiXinListener so either platform can bring up
// the shared gateway independently. Returns true if the gateway is ready.
func (h *Handler) ensureIMGateway(ctx context.Context) bool {
	h.imGatewayMu.Lock()
	if h.imGateway != nil {
		h.imGatewayMu.Unlock()
		return true
	}
	h.imGatewayMu.Unlock()

	// Build the mapping repo outside the lock so that a panic in the
	// constructor can't corrupt mutex state for the deferred unlock.
	store, err := imservice.NewStore()
	if err != nil {
		logger.Errorf(ctx, "[Handler] create IM store failed: %v", err)
		return false
	}

	h.imGatewayMu.Lock()
	defer h.imGatewayMu.Unlock()
	if h.imGateway != nil {
		return true
	}
	h.imGateway = newIMGateway(h, store)
	return h.imGateway != nil
}

// StartIMListeners starts all IM platform listeners in sequence. Used from
// backend/cmd/web/main.go; per-platform Start* helpers remain public so settings/
// restart flows can target them individually.
func (h *Handler) StartIMListeners(ctx context.Context) {
	if h.ensureIMGateway(ctx) {
		h.startLarkListener(ctx)
		h.startWeiXinListener(ctx)
	}
	if h.wechatOutbox != nil {
		h.wechatOutbox.Start(ctx)
	}
}

// StopIMListeners stops every IM platform listener that StartIMListeners
// brought up. Called from backend/cmd/web/main.go's shutdown path BEFORE HTTP
// shutdown so the listeners' WebSocket / long-poll goroutines unwind under
// our control instead of being torn down implicitly when the root context
// cancels — the implicit teardown path produces a misleading
// "[lark/sdk] receive message failed: ... use of closed network connection"
// WARN on every restart even though the close is fully expected.
func (h *Handler) StopIMListeners() {
	if h.larkManager != nil {
		h.larkManager.Stop()
	}
	if h.wechatManager != nil {
		h.wechatManager.Stop()
	}
}

func (h *Handler) startLarkListener(ctx context.Context) {
	settingsSvc := h.settingsService
	replier := larklisten.NewReplier(settingsSvc.GetLarkConfig)
	h.imGateway.RegisterReplier(messaging.PlatformLark, replier)

	mgr := larklisten.NewManager(h.imGateway, settingsSvc.GetLarkConfig)
	mgr.Start(ctx)
	h.larkManager = mgr
}

// startWeiXinListener wires the WeChat iLink listener into the shared
// imGateway. When no WeChat credentials are saved yet, the Manager logs a
// warning and stays idle — the Web scan-to-login API later calls
// wechatManager.Restart() after saving credentials to bring the listener up.
func (h *Handler) startWeiXinListener(ctx context.Context) {
	credsProvider := func() []*ilink.Credentials {
		creds, err := ilink.LoadAllCredentials()
		if err != nil {
			logger.Warnf(ctx, "[Handler] load wechat credentials failed: %v", err)
			return nil
		}
		return creds
	}

	// Listener and Replier share one instance so the listener can call
	// replier.RegisterIncoming(msg, botID) to populate msgMeta/userToken.
	replier := wechatlisten.NewReplier(credsProvider)
	h.imGateway.RegisterReplier(messaging.PlatformWeChat, replier)

	mgr := wechatlisten.NewManager(h.imGateway, replier, credsProvider)
	mgr.Start(ctx)
	h.wechatManager = mgr
}

// getOrCreateSessionService returns (or creates) the session.Service for the given jobID.
func (h *Handler) getOrCreateSessionService(wsID, jobID string) (session.Service, error) {
	h.sessionMu.RLock()
	entry, ok := h.sessionServices[jobID]
	h.sessionMu.RUnlock()
	if ok {
		entry.touch()
		return entry.svc, nil
	}

	h.sessionMu.Lock()
	defer h.sessionMu.Unlock()

	// Double-check after acquiring write lock
	if entry, ok := h.sessionServices[jobID]; ok {
		entry.touch()
		return entry.svc, nil
	}

	ss, err := session.NewService(wsID, jobID)
	if err != nil {
		return nil, err
	}
	h.sessionServices[jobID] = newSessionEntry(ss)
	return ss, nil
}

// cleanupSessions cancels and deletes all AI Providers/sessions for the given job.
// Cache keys for AI Provider services are (wsID, jobID, sessionID), so we must
// pass the job dimensions through; using sessionID alone would silently
// no-op if a different job happened to mint the same sessionID.
func (h *Handler) cleanupSessions(wsID, jobID string, sessionIDs []string) error {
	if len(sessionIDs) == 0 {
		return nil
	}
	// Reload the session service from disk if it was evicted (idle timeout
	// or never preloaded). Without this fallback, ss.Delete(sid) would
	// silently no-op and leave on-disk session metadata flagged as live
	// even though the caller intended to delete it.
	ss, err := h.getOrCreateSessionService(wsID, jobID)
	if err != nil {
		logger.Errorf(context.Background(),
			"[Handler] cleanupSessions: load session service failed: wsId=%s jobId=%s err=%v",
			wsID, jobID, err)
		return fmt.Errorf("load session service for cleanup: %w", err)
	}
	for _, sid := range sessionIDs {
		if lease, ok := h.acpAIProviderService.Get(wsID, jobID, sid); ok {
			lease.Value.StopAndFlush()
			lease.Release()
		}
		if ss != nil {
			if err := ss.Delete(sid); err != nil {
				return fmt.Errorf("delete session %s: %w", sid, err)
			}
		}
		h.acpAIProviderService.Delete(wsID, jobID, sid)
	}
	return nil
}

// jobAllSessionIDs returns every session owned by a job — its SessionIDs
// plus its graph node GraphSessionIDs — de-duplicated. Used by the
// delete paths so a graph job's node sessions are torn down too and never leak.
func jobAllSessionIDs(j *model.Job) []string {
	if len(j.GraphSessionIDs) == 0 {
		return j.SessionIDs
	}
	seen := make(map[string]struct{}, len(j.SessionIDs)+len(j.GraphSessionIDs))
	all := make([]string, 0, len(j.SessionIDs)+len(j.GraphSessionIDs))
	for _, sid := range j.SessionIDs {
		if _, ok := seen[sid]; ok {
			continue
		}
		seen[sid] = struct{}{}
		all = append(all, sid)
	}
	for _, sid := range j.GraphSessionIDs {
		if _, ok := seen[sid]; ok {
			continue
		}
		seen[sid] = struct{}{}
		all = append(all, sid)
	}
	return all
}

// releaseJobAIProviders releases AI Provider resources (ACP in-memory objects) for a
// finished job. Unlike cleanupSessions, this does NOT delete session
// metadata — it only frees the in-memory AI Provider instances that hold model
// connections and runtime references, so they can be garbage collected.
// The session service entry is kept: finished jobs can still receive
// interactive messages; the idle eviction will clean it up later.
func (h *Handler) releaseJobAIProviders(j *model.Job) {
	for _, sid := range j.SessionIDs {
		h.acpAIProviderService.Delete(j.AgentID, j.ID, sid)
	}
}

// getSessionByID looks up a session across all job-scoped session services.
func (h *Handler) getSessionByID(sessionID string) (*model.Session, session.Service, bool) {
	h.sessionMu.RLock()
	defer h.sessionMu.RUnlock()
	for _, entry := range h.sessionServices {
		if s, ok := entry.svc.Get(sessionID); ok {
			entry.touch()
			return s, entry.svc, true
		}
	}
	return nil, nil, false
}

// lookupSessionService returns the session.Service that owns sessionID,
// reloading from disk when the service entry was evicted (idle timeout).
// Metadata update paths should prefer this over
// getSessionByID so eviction does not cause silent no-ops on title / model /
// ACP-mode updates.
func (h *Handler) lookupSessionService(sessionID string) (session.Service, bool) {
	if _, ss, ok := h.getSessionByID(sessionID); ok {
		return ss, true
	}
	if _, ok := h.reloadSessionByID(sessionID); !ok {
		return nil, false
	}
	if _, ss, ok := h.getSessionByID(sessionID); ok {
		return ss, true
	}
	return nil, false
}

// lookupSession returns the session pointer (read-only) across all
// job-scoped session services, reloading from disk when the service entry
// was evicted.
func (h *Handler) lookupSession(sessionID string) (*model.Session, bool) {
	if s, _, ok := h.getSessionByID(sessionID); ok {
		return s, true
	}
	return h.reloadSessionByID(sessionID)
}

// reloadSessionByID finds a session by scanning all jobs for the given session ID,
// then reloads the session service from disk via getOrCreateSessionService.
// This handles the case where the session service was evicted from memory
// (e.g., idle timeout).
func (h *Handler) reloadSessionByID(sessionID string) (*model.Session, bool) {
	// Find the job that owns this session. Scan both SessionIDs and
	// GraphSessionIDs (graph node sessions) so an interactive
	// message targeting a finished graph node's session can reload it from disk
	// after the session service was evicted.
	for _, j := range h.jobService.List() {
		if !sessionBelongsToJob(j, sessionID) {
			continue
		}
		ss, err := h.getOrCreateSessionService(j.AgentID, j.ID)
		if err != nil {
			logger.Error("[reloadSessionByID] getOrCreateSessionService failed: %v, sessionId=%s, jobId=%s, wsId=%s", err, sessionID, j.ID, j.AgentID)
			return nil, false
		}
		if s, ok := ss.Get(sessionID); ok {
			return s, true
		}
		logger.Error("[reloadSessionByID] session not found after reload from disk, sessionId=%s, jobId=%s", sessionID, j.ID)
		return nil, false
	}
	return nil, false
}

// sessionBelongsToJob reports whether sessionID is owned by job j, checking
// both its SessionIDs and its graph node GraphSessionIDs.
func sessionBelongsToJob(j *model.Job, sessionID string) bool {
	for _, sid := range j.SessionIDs {
		if sid == sessionID {
			return true
		}
	}
	for _, sid := range j.GraphSessionIDs {
		if sid == sessionID {
			return true
		}
	}
	return false
}

// sessionIdleTimeout is how long a session service entry can sit idle
// (no getOrCreateSessionService / getSessionByID calls) before eviction.
// Evicted entries are re-created from disk on next access.
const sessionIdleTimeout = 1 * time.Hour

// sessionEvictInterval controls how often the idle session eviction runs.
const sessionEvictInterval = 10 * time.Minute

// evictIdleSessionServices periodically removes session service entries
// for jobs that haven't been accessed recently. This prevents unbounded
// memory growth from interactive jobs that accumulate over time.
// Evicted entries will be lazily re-created by getOrCreateSessionService
// on the next request, so this is safe even if the job is still active.
func (h *Handler) evictIdleSessionServices(ctx context.Context) {
	ticker := time.NewTicker(sessionEvictInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			h.doEvictIdleSessions()
		}
	}
}

func (h *Handler) doEvictIdleSessions() {
	// Phase 1: collect candidates under read lock (no external calls).
	h.sessionMu.RLock()
	var candidates []string
	for jobID, entry := range h.sessionServices {
		if entry.idleDuration() > sessionIdleTimeout {
			candidates = append(candidates, jobID)
		}
	}
	h.sessionMu.RUnlock()

	if len(candidates) == 0 {
		return
	}

	// Phase 2: filter out running jobs without holding sessionMu.
	var toEvict []string
	for _, jobID := range candidates {
		if j, ok := h.jobService.Get(jobID); ok && j.Status == model.JobStatusRunning {
			continue
		}
		toEvict = append(toEvict, jobID)
	}

	if len(toEvict) == 0 {
		return
	}

	// Phase 3: evict under write lock.
	h.sessionMu.Lock()
	var evicted int
	for _, jobID := range toEvict {
		if entry, ok := h.sessionServices[jobID]; ok && entry.idleDuration() > sessionIdleTimeout {
			delete(h.sessionServices, jobID)
			evicted++
		}
	}
	h.sessionMu.Unlock()
	if evicted > 0 {
		logger.Info("[Handler] evicted %d idle session service entries", evicted)
	}
}
