import { lazy, Suspense, useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { HomeNavigation } from './components/HomeNavigation';
import type { CommandAction, FileAttachment, WorkspaceInfo } from './types';
import { Settings, type SettingsTab } from './components/settings/Settings';
import { ConnectionStatusProvider } from './contexts/ConnectionStatus';
import { markBootStage, reportBootFailure } from './utils/boot';
import { prefetchSkills } from './utils/skills';
import { useAuthPrincipal } from './auth';
import { fetchLatestConversationJobId } from './api/jobs';
import type { JobSnapshotIdentity } from './hooks/useJobChat';
import { claimJobCreateIntent, clearJobCreateIntent, clearJobCreateIntentScope } from './utils/jobCreateIntent';
import {
  DEFAULT_WORKSPACE_ID,
  forgetConversationJob,
  getLastConversationJobId,
  getLastUsedWorkspaceId,
  loadWorkspacePrefs,
  registerWorkspaceColors,
  rememberConversationJob,
  setLastUsedWorkspaceId,
} from './utils/workspace';
import {
  getJobIdFromUrl,
  getSessionIdFromUrl,
  getShareTokenFromUrl,
  getWorkspaceIdFromUrl,
  getWorkspaceViewFromUrl,
  isWorkspaceHomeUrl,
  updateUrlWithJobId,
  updateUrlWithWorkspaceId,
  updateUrlWithWorkspaceView,
  type WorkspaceView,
} from './utils/appRoute';
import './App.css';

const JobChat = lazy(() =>
  import('./components/JobChat').then((module) => ({ default: module.JobChat })),
);
const ChatPage = lazy(() =>
  import('./components/ChatPage').then((module) => ({ default: module.ChatPage })),
);
const GraphWorkflowPage = lazy(() =>
  import('./components/GraphWorkflowPage').then((module) => ({ default: module.GraphWorkflowPage })),
);
const StatsPage = lazy(() =>
  import('./components/stats/StatsPage').then((module) => ({ default: module.StatsPage })),
);

const TimerManagement = lazy(() => import('./components/TimerManagement'));
const PushMessagesPage = lazy(() => import('./components/PushMessagesPage'));

const workspaceViewPermissions = {
  stats: 'stats.read',
  timers: 'schedule.read',
  graph: 'workflow.read',
  pushMessages: 'job.read',
} satisfies Record<WorkspaceView, string>;

function LazyPageFallback() {
  const { t } = useTranslation();
  return <div className="app-lazy-loading" role="status">{t('common.loading')}</div>;
}

function WorkspaceApp() {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const userId = principal?.user.id;
  const canReadJobs = principal?.permissions.includes('job.read') ?? false;
  const [showChat, setShowChat] = useState(() => !!getJobIdFromUrl());
  const [initialMessage, setInitialMessage] = useState<string | null>(null);
  const [initialMessageClientId, setInitialMessageClientId] = useState<string | undefined>(undefined);
  const initialMessageClientIdRef = useRef<string | undefined>(undefined);
  const [initialImageUrls, setInitialImageUrls] = useState<string[] | undefined>();
  const [initialFileAttachments, setInitialFileAttachments] = useState<FileAttachment[] | undefined>();
  const [currentJobId, setCurrentJobId] = useState<string | undefined>(() => getJobIdFromUrl());
  const [initialSessionId, setInitialSessionId] = useState<string | undefined>(() => getSessionIdFromUrl());
  const [shareToken] = useState<string | undefined>(() => getShareTokenFromUrl());
  const isReadonly = !!shareToken;
  const canRestoreHomeConversation = !isReadonly && canReadJobs && !!principal?.permissions.includes('workspace.read');
  useEffect(() => {
    if (!isReadonly) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('workspaceId')) return;
    url.searchParams.delete('workspaceId');
    window.history.replaceState({}, '', url.toString());
  }, [isReadonly]);
  const [isInitializing, setIsInitializing] = useState(false);
  const [initialWorkdir, setInitialWorkdir] = useState<string | undefined>();
  const [initialModelId, setInitialModelId] = useState<string | undefined>();
  const [initialAIProviderType, setInitialAIProviderType] = useState<string | undefined>();
  const [initialAcpMode, setInitialAcpMode] = useState<string | undefined>();
  const [initialAcpThoughtLevel, setInitialAcpThoughtLevel] = useState<string | undefined>();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('general');
  const [workspaceView, setWorkspaceView] = useState(getWorkspaceViewFromUrl);
  const [workspaceInitializing, setWorkspaceInitializing] = useState(true);
  const homeJobLookupRef = useRef<AbortController | null>(null);
  const [loadingHomeJob, setLoadingHomeJob] = useState(false);
  const [homeJobLookupError, setHomeJobLookupError] = useState<string | null>(null);
  const graphDirtyRef = useRef(false);
  const [homeRefreshKey, setHomeRefreshKey] = useState(0);
  const [missingJobNotice, setMissingJobNotice] = useState<{ id: string; detail: string } | null>(null);

  // Workspace state. On first load:
  //   1. Try URL `?workspaceId=...`.
  //   2. Fall back to the last-used workspace from localStorage.
  //   3. Fall back to the default workspace (ws-1).
  // localStorage holds per-workspace cached metadata so the UI has something
  // to show before the async /workspace/list round-trip completes.
  const [currentWorkspace, setCurrentWorkspace] = useState<WorkspaceInfo | undefined>(() => {
    // A public share derives its optional source label exclusively from the
    // server's share projection. Never consult the viewer's private cache:
    // it may be stale or belong to an unrelated Quartet installation.
    if (isReadonly) return undefined;
    const wsId = getWorkspaceIdFromUrl() || getLastUsedWorkspaceId();
    if (wsId) {
      const saved = localStorage.getItem(`workspace_${wsId}`);
      if (saved) {
        try { return JSON.parse(saved); } catch { /* ignore */ }
      }
      // We know the ID even if the metadata cache isn't there yet — populate
      // a stub so routing stays consistent; handleSelectWorkspace will replace
      // this once the real workspace is fetched.
      return { id: wsId, title: '', description: '', workdir: '' };
    }
    return undefined;
  });

  // Warm the "/" completion skill list. Keyed on the active workspace: the
  // project scope belongs to that workspace's workdir, so switching workspace
  // warms a different list.
  useEffect(() => {
    if (!isReadonly && principal?.permissions.includes('skills.read')) prefetchSkills(currentWorkspace?.id);
  }, [isReadonly, principal, currentWorkspace?.id]);

  const canLeaveWorkspaceView = useCallback(() => (
    workspaceView !== 'graph' || !graphDirtyRef.current || window.confirm(t('graph.messages.discardUnsavedConfirm'))
  ), [workspaceView, t]);

  const resetInitialChat = useCallback(() => {
    setInitialMessage(null);
    initialMessageClientIdRef.current = undefined;
    setInitialMessageClientId(undefined);
    setInitialImageUrls(undefined);
    setInitialFileAttachments(undefined);
    setInitialWorkdir(undefined);
    setInitialModelId(undefined);
    setInitialAIProviderType(undefined);
    setInitialAcpMode(undefined);
    setInitialAcpThoughtLevel(undefined);
    setInitialSessionId(undefined);
  }, []);

  const cancelHomeJobLookup = useCallback(() => {
    homeJobLookupRef.current?.abort();
    homeJobLookupRef.current = null;
    setLoadingHomeJob(false);
    setHomeJobLookupError(null);
  }, []);

  useEffect(() => () => homeJobLookupRef.current?.abort(), [canRestoreHomeConversation, userId]);

  const showWorkspaceHome = useCallback((workspaceId?: string, unavailableJobId?: string) => {
    cancelHomeJobLookup();
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
    if (!unavailableJobId) setMissingJobNotice(null);
    if (!canRestoreHomeConversation || !userId || !workspaceId) return;

    const openConversation = (jobId: string) => {
      updateUrlWithJobId(jobId, { homeWorkspaceId: workspaceId });
      setCurrentJobId(jobId);
      setShowChat(true);
    };
    const remembered = getLastConversationJobId(userId, workspaceId);
    if (remembered && remembered !== unavailableJobId) {
      openConversation(remembered);
      return;
    }

    const controller = new AbortController();
    const homeUrl = window.location.href;
    homeJobLookupRef.current = controller;
    setLoadingHomeJob(true);
    // A workspace switch, history navigation, or an explicit Job can take
    // over the current entry while the list is loading.
    const isCurrentEntry = () => !controller.signal.aborted && window.location.href === homeUrl;
    void fetchLatestConversationJobId(workspaceId, controller.signal, unavailableJobId)
      .then((jobId) => {
        if (jobId && isCurrentEntry()) openConversation(jobId);
      })
      .catch((error: unknown) => {
        if (isCurrentEntry()) setHomeJobLookupError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (homeJobLookupRef.current !== controller) return;
        homeJobLookupRef.current = null;
        setLoadingHomeJob(false);
      });
  }, [canRestoreHomeConversation, userId, cancelHomeJobLookup, resetInitialChat]);

  useEffect(() => {
    const handlePopState = () => {
      const nextView = getWorkspaceViewFromUrl();
      if (workspaceView !== nextView && !canLeaveWorkspaceView()) {
        updateUrlWithWorkspaceView('graph', { workspaceId: currentWorkspace?.id });
        return;
      }
      cancelHomeJobLookup();
      const jobId = getJobIdFromUrl();
      const isHome = isWorkspaceHomeUrl();
      const wsId = getWorkspaceIdFromUrl() || (isHome ? getLastUsedWorkspaceId() || DEFAULT_WORKSPACE_ID : undefined);
      const sid = getSessionIdFromUrl();
      if (!jobId || jobId !== currentJobId) resetInitialChat();
      setMissingJobNotice(null);
      setWorkspaceView(nextView);
      setCurrentJobId(jobId);
      setInitialSessionId(sid);
      setShowChat(nextView !== 'graph' && !!jobId);
      if (!wsId) {
        setCurrentWorkspace(undefined);
      } else if (!currentWorkspace || currentWorkspace.id !== wsId) {
        const saved = localStorage.getItem(`workspace_${wsId}`);
        let ws: WorkspaceInfo | undefined;
        if (saved) {
          try { ws = JSON.parse(saved); } catch { /* ignore */ }
        }
        // Cache miss (or parse failure): keep the workspace ID in sync with the
        // URL so routing + new-job creation don't keep using a stale workspace.
        if (!ws) {
          ws = { id: wsId, title: '', description: '', workdir: '' };
        }
        setCurrentWorkspace(ws);
      }
      if (isHome) showWorkspaceHome(wsId);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [cancelHomeJobLookup, canLeaveWorkspaceView, currentJobId, currentWorkspace, resetInitialChat, showWorkspaceHome, workspaceView]);

  const handleSelectWorkspace = useCallback((ws: WorkspaceInfo) => {
    setCurrentWorkspace(ws);
    localStorage.setItem(`workspace_${ws.id}`, JSON.stringify(ws));
    setLastUsedWorkspaceId(ws.id);
    updateUrlWithWorkspaceId(ws.id);
  }, []);

  const handleOpenWorkspaceHome = useCallback((ws: WorkspaceInfo) => {
    handleSelectWorkspace(ws);
    setWorkspaceView(undefined);
    showWorkspaceHome(ws.id);
  }, [handleSelectWorkspace, showWorkspaceHome]);

  // First-boot workspace bootstrap. Resolves the current workspace against
  // the real list from the server:
  //   - URL workspace missing in list → fall back to ws-1
  //   - Stub metadata (title/workdir empty) → fill in from the server
  //   - No workspace selected at all → fall back to ws-1
  // This also guarantees the UI has a real workspace object for first-time
  // users (the server creates ws-1 on boot; we just need to fetch it).
  useEffect(() => {
    if (isReadonly) {
      markBootStage('workspace-initialization-skipped', 'public-share');
      return;
    }
    if (!principal?.permissions.includes('workspace.read')) {
      markBootStage('workspace-initialization-skipped', 'permission');
      return;
    }
    let cancelled = false;
    const isHomeEntry = isWorkspaceHomeUrl();
    markBootStage('workspace-initialization-start');
    (async () => {
      try {
        const res = await fetch('/api/v1/workspace/list');
        const rawBody = await res.text();
        if (!res.ok) {
          const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
          throw new Error(`GET /api/v1/workspace/list returned HTTP ${status}${rawBody ? `\n${rawBody}` : ''}`);
        }
        let data: { workspaces?: WorkspaceInfo[] };
        try {
          data = JSON.parse(rawBody) as { workspaces?: WorkspaceInfo[] };
        } catch (error) {
          throw new Error(`GET /api/v1/workspace/list returned invalid JSON\n${rawBody}`, { cause: error });
        }
        const list: WorkspaceInfo[] = data?.workspaces || [];
        if (cancelled) return;
        if (list.length === 0) throw new Error('GET /api/v1/workspace/list returned an empty workspace list');

        registerWorkspaceColors(list);

        // Cache every workspace so later lookups (e.g. workspace tags on Job
        // rows) have something to show synchronously.
        for (const ws of list) {
          localStorage.setItem(`workspace_${ws.id}`, JSON.stringify(ws));
        }

        const urlId = getWorkspaceIdFromUrl();
        const currentId = currentWorkspace?.id;
        const targetId = urlId || currentId || getLastUsedWorkspaceId() || DEFAULT_WORKSPACE_ID;
        const found = list.find((ws) => ws.id === targetId)
          ?? list.find((ws) => ws.id === DEFAULT_WORKSPACE_ID)
          ?? list[0];
        if (!found) return;

        // Keep the resolved workspace in the URL when first opening the app.
        if (!urlId) {
          const url = new URL(window.location.href);
          url.searchParams.set('workspaceId', found.id);
          window.history.replaceState(window.history.state, '', url.toString());
        }

        setCurrentWorkspace(found);
        localStorage.setItem(`workspace_${found.id}`, JSON.stringify(found));
        setLastUsedWorkspaceId(found.id);
        if (isHomeEntry && isWorkspaceHomeUrl()) {
          showWorkspaceHome(found.id);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.stack || error.message : String(error);
        markBootStage('workspace-initialization-failed', detail);
        reportBootFailure('WORKSPACE_INITIALIZATION_ERROR', detail);
        console.error('[App] workspace initialization failed', error);
      } finally {
        if (!cancelled) setWorkspaceInitializing(false);
        markBootStage('workspace-initialization-finished');
      }
    })();
    return () => { cancelled = true; };
    // Only runs once at mount — intentionally no deps on currentWorkspace to
    // avoid re-running when user switches workspaces.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReadonly, principal, showWorkspaceHome]);


  // Normal chat: create job then navigate
  const handleStartChat = useCallback(async (message: string, modelId: string, type: string, workdir?: string, imageUrls?: string[], fileAttachments?: FileAttachment[], acpMode?: string, acpThoughtLevel?: string) => {
    setMissingJobNotice(null);
    setIsInitializing(true);
    try {
      // Web-only: workspace-level default AI Provider/model takes priority over the
      // explicit selection only when the caller didn't pick anything. In this
      // handler the caller always passes AI Provider/model from the UI dropdown, so
      // workspace prefs only fill in when the UI hasn't made a choice.
      const prefs = loadWorkspacePrefs(currentWorkspace?.id);
      const effectiveType = type || prefs.defaultAIProvider || '';
      const effectiveModel = modelId || prefs.defaultModel || '';
      const body: Record<string, unknown> = {
        modelId: effectiveModel,
        aiProviderType: effectiveType,
        mode: 'interactive',
      };
      if (workdir) body.workdir = workdir;
      // Fallback to the default workspace when currentWorkspace hasn't been
      // resolved yet (first-time users whose URL + localStorage are empty
      // while /workspace/list is still in flight). Mirrors the bootstrap
      // fallback in the workspace-list effect, so job creation never fires
      // an empty workspaceId and trips the server's strict validation.
      body.workspaceId = currentWorkspace?.id ?? DEFAULT_WORKSPACE_ID;
      if (acpMode) body.acpMode = acpMode;
      if (acpThoughtLevel) body.acpThoughtLevel = acpThoughtLevel;
      const createIntentID = claimJobCreateIntent('start-chat', body);
      body.clientMessageId = createIntentID;

      const response = await fetch('/api/v1/job/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        clearJobCreateIntent('start-chat', createIntentID);
        const errData = await response.json().catch(() => null);
        throw new Error(errData?.error || `HTTP ${response.status}`);
      }
      const data = await response.json();
      const jobId = data.jobId;
      if (!jobId) throw new Error('POST /api/v1/job/create returned an empty jobId');
      const messageClientId = `initial-${createIntentID}`;
      clearJobCreateIntent('start-chat', createIntentID);

      updateUrlWithJobId(jobId);
      setCurrentJobId(jobId);
      initialMessageClientIdRef.current = messageClientId;
      setInitialMessageClientId(messageClientId);
      setInitialMessage(message);
      setInitialImageUrls(imageUrls);
      setInitialFileAttachments(fileAttachments);
      setInitialWorkdir(workdir);
      setInitialModelId(modelId);
      setInitialAIProviderType(type);
      setInitialAcpMode(acpMode);
      setInitialAcpThoughtLevel(acpThoughtLevel);
      setShowChat(true);
    } catch (err) {
      console.error('Failed to create job:', err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`Failed to start chat: ${msg}`);
    } finally {
      setIsInitializing(false);
    }
  }, [currentWorkspace]);

  // The home page hands the first message to JobChat after creating the Job.
  // Consume that one-shot handoff only after the message endpoint acknowledges
  // it. Keeping the clientMessageId in App makes a remount before the response
  // idempotent; clearing the payload after the response prevents later view
  // switches (for example Chat -> Statistics -> Chat) from posting it again.
  const handleInitialMessageAccepted = useCallback((clientMessageId: string) => {
    if (initialMessageClientIdRef.current !== clientMessageId) return;
    initialMessageClientIdRef.current = undefined;
    setInitialMessageClientId(undefined);
    setInitialMessage(null);
    setInitialImageUrls(undefined);
    setInitialFileAttachments(undefined);
  }, []);

  const handleStartNewChat = useCallback(async (modelId: string, aiProviderType: string, workdir?: string) => {
    setMissingJobNotice(null);
    setIsInitializing(true);
    try {
      const body: Record<string, unknown> = {
        modelId,
        aiProviderType,
        mode: 'interactive',
      };
      if (workdir) body.workdir = workdir;
      body.workspaceId = currentWorkspace?.id ?? DEFAULT_WORKSPACE_ID;
      const createIntentID = claimJobCreateIntent('start-new-chat', body);
      body.clientMessageId = createIntentID;

      const response = await fetch('/api/v1/job/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        clearJobCreateIntent('start-new-chat', createIntentID);
        const errData = await response.json().catch(() => null);
        throw new Error(errData?.error || `HTTP ${response.status}`);
      }
      const data = await response.json();
      const jobId = data.jobId;
      if (!jobId) throw new Error('POST /api/v1/job/create returned an empty jobId');
      clearJobCreateIntent('start-new-chat', createIntentID);

      updateUrlWithJobId(jobId);
      setCurrentJobId(jobId);
      setInitialMessage(null);
      setInitialImageUrls(undefined);
      setInitialFileAttachments(undefined);
      setInitialWorkdir(workdir);
      setInitialModelId(modelId);
      setInitialAIProviderType(aiProviderType);
      setInitialAcpMode(undefined);
      setShowChat(true);
    } catch (err) {
      console.error('Failed to create new chat:', err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`Failed to start new chat: ${msg}`);
    } finally {
      setIsInitializing(false);
    }
  }, [currentWorkspace]);

  const handleNewChat = useCallback(() => {
    setMissingJobNotice(null);
    // Go back to ChatPage (within workspace context)
    const url = new URL(window.location.href);
    url.searchParams.delete('jobId');
    url.searchParams.delete('sessionId');
    if (url.searchParams.has('timerExecutionId')) {
      url.searchParams.set('view', 'timers');
      setWorkspaceView('timers');
    } else {
      url.searchParams.set('view', 'newConversation');
    }
    window.history.pushState({}, '', url.toString());
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
  }, [resetInitialChat]);

  // The home-page job list spans workspaces. Use the selected job's workspace
  // ID when available to keep currentWorkspace and the URL in sync.
  const handleSelectJob = useCallback((jobId: string, jobWorkspaceId?: string) => {
    setMissingJobNotice(null);
    if (jobWorkspaceId && jobWorkspaceId !== currentWorkspace?.id) {
      // Resolve workspace metadata from the localStorage cache populated by
      // the bootstrap fetch; fall back to a stub so routing stays consistent
      // while the real record loads.
      const saved = localStorage.getItem(`workspace_${jobWorkspaceId}`);
      let ws: WorkspaceInfo | undefined;
      if (saved) {
        try { ws = JSON.parse(saved); } catch { /* ignore */ }
      }
      if (!ws) {
        ws = { id: jobWorkspaceId, title: '', description: '', workdir: '' };
      }
      setCurrentWorkspace(ws);
      setLastUsedWorkspaceId(ws.id);
      const url = new URL(window.location.href);
      url.searchParams.set('workspaceId', jobWorkspaceId);
      url.searchParams.delete('sessionId');
      url.searchParams.delete('view');
      url.searchParams.set('jobId', jobId);
      window.history.pushState({}, '', url.toString());
    } else {
      updateUrlWithJobId(jobId);
    }
    resetInitialChat();
    setCurrentJobId(jobId);
    setShowChat(true);
  }, [currentWorkspace, resetInitialChat]);

  const clearUnavailableJob = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete('jobId');
    url.searchParams.delete('sessionId');
    window.history.replaceState({}, '', url.toString());
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
  }, [resetInitialChat]);

  const forgetUnavailableJob = useCallback((jobId: string) => {
    const homeWorkspaceId = window.history.state?.homeWorkspaceId as string | undefined;
    const workspaceId = homeWorkspaceId || getWorkspaceIdFromUrl() || currentWorkspace?.id;
    const wasRemembered = userId && workspaceId && getLastConversationJobId(userId, workspaceId) === jobId;
    if (userId && workspaceId) forgetConversationJob(userId, workspaceId, jobId);
    clearUnavailableJob();
    if (homeWorkspaceId && wasRemembered) showWorkspaceHome(homeWorkspaceId, jobId);
  }, [clearUnavailableJob, currentWorkspace?.id, showWorkspaceHome, userId]);

  const handleJobLoaded = useCallback((jobId: string, job: JobSnapshotIdentity) => {
    if (getJobIdFromUrl() !== jobId) return false;
    if (!canRestoreHomeConversation || !userId) return;
    const homeWorkspaceId = window.history.state?.homeWorkspaceId as string | undefined;
    const isConversation = (job.mode ?? 'interactive') === 'interactive' && !job.scheduleId;
    if (homeWorkspaceId && (job.id !== jobId || job.workspaceId !== homeWorkspaceId || !isConversation)) {
      forgetUnavailableJob(jobId);
      return false;
    }
    if (job.id === jobId && isConversation && job.workspaceId) {
      rememberConversationJob(userId, job.workspaceId, job.id);
    }
  }, [canRestoreHomeConversation, userId, forgetUnavailableJob]);

  const handleJobNotFound = useCallback((staleJobId: string, detail: string) => {
    if (getJobIdFromUrl() !== staleJobId) return;
    forgetUnavailableJob(staleJobId);
    setMissingJobNotice({ id: staleJobId, detail });
  }, [forgetUnavailableJob]);

  // The `/ws` command switches workspace and reuses or creates an empty Job.
  // Empty Job = sessionCount === 0 (an existing job becomes non-empty
  // as soon as the first message creates a session).
  //
  // New-job AI Provider/model resolution uses workspace-level preferences.
  // Workdir comes from the target workspace.
  //
  // Returns the target jobId when we successfully land on a Job (reused or
  // created), or null on failure. On null the caller falls back to dropping
  // the user on the workspace home.
  const reuseOrCreateJobInWorkspace = useCallback(async (ws: WorkspaceInfo): Promise<string | null> => {
    // 1. Look for the latest empty Job in the target workspace.
    //    Filters:
    //      - excludeScheduled=true: skip scheduled-task-triggered Jobs; users
    //        don't want /ws to drop them into a cron-owned chat
    //      - mode === 'interactive': Graph jobs own a separate lifecycle
    //      - sessionCount === 0: treat "no session created yet" as "no
    //        messages yet". This approximates an empty message list closely
    //        enough for the reuse-or-create flow.
    try {
      const res = await fetch(`/api/v1/job/list?workspaceId=${encodeURIComponent(ws.id)}&limit=50&excludeScheduled=true`);
      if (res.ok) {
        const data = await res.json();
        const jobs = (data?.jobs || []) as Array<{ id: string; sessionCount: number; updatedAt: number; mode?: string; scheduleId?: string }>;
        const empty = jobs
          .filter((j) => !j.scheduleId && (j.mode ?? 'interactive') === 'interactive' && (j.sessionCount || 0) === 0)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        if (empty.length > 0) {
          clearJobCreateIntentScope(`workspace:${ws.id}`);
          return empty[0].id;
        }
      }
    } catch (err) {
      console.error('[reuseOrCreateJob] list failed:', err);
    }

    // 2. No empty Job — create one from workspace-level preferences.
    let aiProviderType = '';
    let modelId = '';
    const acpMode = '';
    const acpThoughtLevel = '';
    const prefs = loadWorkspacePrefs(ws.id);
    if (prefs.defaultAIProvider) aiProviderType = prefs.defaultAIProvider;
    if (prefs.defaultModel) modelId = prefs.defaultModel;
    if (!aiProviderType) {
      console.error('[reuseOrCreateJob] no ai_provider_type available; configure a workspace default');
      return null;
    }

    const body: Record<string, unknown> = {
      modelId,
      aiProviderType,
      mode: 'interactive',
      workspaceId: ws.id,
    };
    if (ws.workdir) body.workdir = ws.workdir;
    if (acpMode) body.acpMode = acpMode;
    if (acpThoughtLevel) body.acpThoughtLevel = acpThoughtLevel;
    const createIntentID = claimJobCreateIntent(`workspace:${ws.id}`, body);
    body.clientMessageId = createIntentID;

    try {
      const createRes = await fetch('/api/v1/job/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!createRes.ok) {
        clearJobCreateIntent(`workspace:${ws.id}`, createIntentID);
        return null;
      }
      const created = await createRes.json();
      const createdJobID = created?.jobId || null;
      clearJobCreateIntent(`workspace:${ws.id}`, createIntentID);
      return createdJobID;
    } catch (err) {
      console.error('[reuseOrCreateJob] create failed:', err);
      return null;
    }
  }, []);

  // Switch from `/ws` and prepare an empty Job for the next message.
  const handleSwitchWorkspaceChat = useCallback(async (ws: WorkspaceInfo) => {
    setIsInitializing(true);
    // Hide the current JobChat immediately. Otherwise, during the await gap the
    // old chat stays mounted while workspaceId prop switches → confusing UI.
    setCurrentJobId(undefined);
    setShowChat(false);
    try {
      handleSelectWorkspace(ws);
      const jobId = await reuseOrCreateJobInWorkspace(ws);
      if (jobId) {
        updateUrlWithJobId(jobId);
        setCurrentJobId(jobId);
        setShowChat(true);
        setInitialMessage(null);
        setInitialImageUrls(undefined);
        setInitialFileAttachments(undefined);
        setInitialModelId(undefined);
        setInitialAIProviderType(undefined);
        setInitialAcpMode(undefined);
        setInitialSessionId(undefined);
      } else {
        // Fallback: land on the workspace home (no Job).
        const url = new URL(window.location.href);
        url.searchParams.delete('jobId');
        url.searchParams.delete('sessionId');
        // Avoid pushing a duplicate entry: handleSelectWorkspace already
        // pushed the workspace URL.
        window.history.replaceState({}, '', url.toString());

        // Make the failure visible; otherwise the user sees the command toast
        // but doesn't understand why the chat didn't switch.
        try {
          alert('切换工作空间成功，但无法创建/复用 Job，已返回首页。请稍后重试或检查服务状态。');
        } catch { /* ignore */ }
      }
    } finally {
      setIsInitializing(false);
    }
  }, [handleSelectWorkspace, reuseOrCreateJobInWorkspace]);

  // Listen for slash-command actions dispatched from the SSE handler
  // (useJobChat) and translate them into the shared public entry functions:
  //   - switch_workspace → chat-page flow: switch to the workspace and reuse
  //     its latest empty Job (or create one) so the next message continues in
  //     that workspace's context.
  //   - bind_job        → switch to the given Job (and its workspace).
  //   - new_job         → immediately create a new Job in the current
  //     workspace inheriting the current Job's AI Provider/model, and navigate to
  //     it.
  useEffect(() => {
    const notifyError = (msg: string, err?: unknown) => {
      if (err) console.error(msg, err);
      try { alert(msg); } catch { /* ignore */ }
    };
    const handler = async (e: Event) => {
      const action = (e as CustomEvent).detail as CommandAction | null;
      if (!action?.type) return;
      try {
        if (action.type === 'switch_workspace' && action.workspaceId) {
          const res = await fetch('/api/v1/workspace/list');
          if (!res.ok) {
            notifyError(`切换工作空间失败：获取工作空间列表失败（HTTP ${res.status}）`);
            return;
          }
          const data = await res.json();
          const list = (data?.workspaces || []) as WorkspaceInfo[];
          registerWorkspaceColors(list);
          const ws = list.find((w) => w.id === action.workspaceId);
          if (!ws) {
            notifyError(`切换工作空间失败：未找到工作空间 ${action.workspaceId}`);
            return;
          }
          await handleSwitchWorkspaceChat(ws);
        } else if (action.type === 'bind_job' && action.jobId) {
          // A cross-workspace `/job <raw-id>` will carry a workspaceId
          // different from the current one. Resolve the target workspace
          // BEFORE touching URL / state — if resolution fails, abort the
          // whole switch so URL + currentWorkspace + localStorage cache
          // stay in sync. (Previously the URL was updated unconditionally
          // which left the footer showing the old workspace name while
          // the URL pointed at a new one.)
          const crossWs = !!action.workspaceId && action.workspaceId !== currentWorkspace?.id;
          let targetWs: WorkspaceInfo | undefined;
          if (crossWs) {
            const saved = localStorage.getItem(`workspace_${action.workspaceId}`);
            if (saved) {
              try { targetWs = JSON.parse(saved); } catch { /* ignore */ }
            }
            if (!targetWs) {
              try {
                const res = await fetch('/api/v1/workspace/list');
                const data = await res.json();
                const list = (data?.workspaces || []) as WorkspaceInfo[];
                registerWorkspaceColors(list);
                targetWs = list.find((w) => w.id === action.workspaceId);
                if (targetWs) {
                  localStorage.setItem(`workspace_${targetWs.id}`, JSON.stringify(targetWs));
                }
              } catch { /* ignore */ }
            }
            if (!targetWs) {
              notifyError(`切换 Job 失败：无法解析目标工作空间 ${action.workspaceId}，已取消切换。`);
              return;
            }
            setCurrentWorkspace(targetWs);
            setLastUsedWorkspaceId(targetWs.id);
          }
          const url = new URL(window.location.href);
          url.searchParams.delete('sessionId');
          url.searchParams.set('jobId', action.jobId);
          if (action.workspaceId) {
            url.searchParams.set('workspaceId', action.workspaceId);
          }
          window.history.pushState({}, '', url.toString());
          setCurrentJobId(action.jobId);
          setShowChat(true);
          // Clear per-session initial bundle so JobChat does a fresh load.
          setInitialMessage(null);
          setInitialImageUrls(undefined);
          setInitialFileAttachments(undefined);
          setInitialModelId(undefined);
          setInitialAIProviderType(undefined);
          setInitialAcpMode(undefined);
          setInitialSessionId(undefined);
        } else if (action.type === 'new_job') {
          // Immediately create a new Job in the current workspace, inheriting
          // AI Provider/model/workdir from the current Job so the user can continue
          // doing the same kind of work in a clean conversation.
          const targetWsId = action.workspaceId || currentWorkspace?.id;
          if (!targetWsId) {
            notifyError('创建新对话失败：当前没有可用的工作空间上下文。');
            return;
          }
          // 1. Read the current Job so we can inherit AI Provider/model/workdir.
          let inheritedAIProvider = '';
          let inheritedModel = '';
          let inheritedWorkdir = '';
          if (currentJobId) {
            try {
              const jobRes = await fetch(`/api/v1/job/${encodeURIComponent(currentJobId)}`);
              if (jobRes.ok) {
                const j = await jobRes.json();
                // The first session's modelId is denormalized onto
                // job.firstModelId. The Job payload has no aiProviderType field,
                // so the AI Provider falls back to workspace preferences below.
                if (j?.firstModelId) inheritedModel = j.firstModelId;
                if (j?.workdir) inheritedWorkdir = j.workdir;
              }
            } catch (err) {
              console.error('[command-action] new_job: read current job failed:', err);
            }
          }
          // 2. Fall back to workspace-level preferences if the current Job
          //    didn't surface an AI Provider (e.g. /new from a fresh empty Job).
          if (!inheritedAIProvider) {
            const prefs = loadWorkspacePrefs(targetWsId);
            if (prefs.defaultAIProvider) inheritedAIProvider = prefs.defaultAIProvider;
            if (!inheritedModel && prefs.defaultModel) inheritedModel = prefs.defaultModel;
          }
          const inheritedAcpMode = '';
          const inheritedAcpThoughtLevel = '';
          if (!inheritedAIProvider) {
            notifyError('创建新对话失败：未配置默认 AI 提供商（请在设置或工作空间偏好中选择默认 AI 提供商）。');
            return;
          }
          // 3. Fall back workdir to the workspace workdir if the current Job
          //    didn't carry one.
          if (!inheritedWorkdir) {
            const saved = localStorage.getItem(`workspace_${targetWsId}`);
            if (saved) {
              try { inheritedWorkdir = JSON.parse(saved)?.workdir || ''; } catch { /* ignore */ }
            }
          }
          // 4. Create the Job.
          const body: Record<string, unknown> = {
            modelId: inheritedModel,
            aiProviderType: inheritedAIProvider,
            mode: 'interactive',
            workspaceId: targetWsId,
          };
          if (inheritedWorkdir) body.workdir = inheritedWorkdir;
          if (inheritedAcpMode) body.acpMode = inheritedAcpMode;
          if (inheritedAcpThoughtLevel) body.acpThoughtLevel = inheritedAcpThoughtLevel;
          const commandCreateScope = `command-new:${currentJobId || targetWsId}`;
          const createIntentID = claimJobCreateIntent(commandCreateScope, body, action.clientMessageId);
          body.clientMessageId = createIntentID;
          try {
            const createRes = await fetch('/api/v1/job/create', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            });
            if (!createRes.ok) {
              clearJobCreateIntent(commandCreateScope, createIntentID);
              const errData = await createRes.json().catch(() => null);
              notifyError(`创建新对话失败：${errData?.error || `HTTP ${createRes.status}`}`);
              return;
            }
            const created = await createRes.json();
            const newJobId = created?.jobId;
            if (!newJobId) return;
            clearJobCreateIntent(commandCreateScope, createIntentID);
            // 5. Navigate to the new Job (stay on the chat page).
            updateUrlWithJobId(newJobId);
            setCurrentJobId(newJobId);
            setShowChat(true);
            setInitialMessage(null);
            setInitialImageUrls(undefined);
            setInitialFileAttachments(undefined);
            setInitialModelId(undefined);
            setInitialAIProviderType(undefined);
            setInitialAcpMode(undefined);
            setInitialSessionId(undefined);
          } catch (err) {
            notifyError('创建新对话失败：网络错误。', err);
          }
        }
      } catch (err) {
        notifyError('命令执行失败：发生未预期的错误。', err);
      }
    };
    window.addEventListener('quartet:command-action', handler);
    return () => window.removeEventListener('quartet:command-action', handler);
  }, [handleSelectWorkspace, handleSwitchWorkspaceChat, currentWorkspace, currentJobId]);

  // Listen for workspace CRUD events from the Settings panel so the
  // currently-displayed workspace metadata (title / workdir in the chat tag)
  // updates without requiring a page reload. Delete events fall back to the
  // default workspace if the deleted one was currently active.
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const ws = (e as CustomEvent).detail as WorkspaceInfo | null;
      if (!ws?.id) return;
      if (currentWorkspace?.id === ws.id) {
        setCurrentWorkspace(ws);
      }
    };
    // Reseed currentWorkspace after the active workspace is deleted. Prefer
    // the localStorage cache (fast, synchronous) but fall back to fetching
    // /workspace/list when the cache is missing — otherwise the UI stays
    // wedged on the deleted workspace's metadata.
    const fallbackToDefaultWorkspace = async () => {
      const applyWs = (ws: WorkspaceInfo) => {
        setCurrentWorkspace(ws);
        setLastUsedWorkspaceId(ws.id);
        const url = new URL(window.location.href);
        url.searchParams.set('workspaceId', ws.id);
        url.searchParams.delete('jobId');
        url.searchParams.delete('sessionId');
        if (!getWorkspaceViewFromUrl()) url.searchParams.delete('view');
        window.history.replaceState({}, '', url.toString());
        if (getWorkspaceViewFromUrl()) {
          resetInitialChat();
          setCurrentJobId(undefined);
          setShowChat(false);
        } else {
          showWorkspaceHome(ws.id);
        }
      };
      const saved = localStorage.getItem(`workspace_${DEFAULT_WORKSPACE_ID}`);
      if (saved) {
        try {
          applyWs(JSON.parse(saved) as WorkspaceInfo);
          return;
        } catch { /* fall through to remote fetch */ }
      }
      try {
        const res = await fetch('/api/v1/workspace/list');
        if (!res.ok) return;
        const data = await res.json();
        const list: WorkspaceInfo[] = data?.workspaces || [];
        registerWorkspaceColors(list);
        const found = list.find((w) => w.id === DEFAULT_WORKSPACE_ID) ?? list[0];
        if (!found) return;
        for (const w of list) {
          localStorage.setItem(`workspace_${w.id}`, JSON.stringify(w));
        }
        applyWs(found);
      } catch (err) {
        console.error('[workspace-deleted] fallback fetch failed:', err);
      }
    };
    const onDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail as { id?: string } | null;
      const deletedId = detail?.id;
      if (!deletedId) return;
      if (currentWorkspace?.id === deletedId) {
        void fallbackToDefaultWorkspace();
      }
    };
    window.addEventListener('quartet:workspace-updated', onUpdated);
    window.addEventListener('quartet:workspace-deleted', onDeleted);
    return () => {
      window.removeEventListener('quartet:workspace-updated', onUpdated);
      window.removeEventListener('quartet:workspace-deleted', onDeleted);
    };
  }, [currentWorkspace, resetInitialChat, showWorkspaceHome]);

  const handleOpenSettings = useCallback(() => {
    setSettingsInitialTab('general');
    setShowSettings(true);
  }, []);
  const handleOpenAIProviderSettings = useCallback(() => {
    setSettingsInitialTab('aiProviders');
    setShowSettings(true);
  }, []);
  const handleCloseSettings = useCallback(() => {
    setShowSettings(false);
    setHomeRefreshKey((key) => key + 1);
  }, []);
  const handleChangeWorkspaceView = useCallback((view?: WorkspaceView) => {
    if (workspaceView === view || !canLeaveWorkspaceView()) return;
    cancelHomeJobLookup();

    // Statistics can also be opened from a conversation and return to it.
    const keepJob = (view ?? workspaceView) === 'stats' && showChat && !!currentJobId;
    updateUrlWithWorkspaceView(view, { keepJob });
    setWorkspaceView(view);
    setMissingJobNotice(null);
    if (!view && !keepJob) {
      showWorkspaceHome(currentWorkspace?.id);
      return;
    }
    if (!keepJob) {
      setShowChat(false);
      setCurrentJobId(undefined);
      setInitialSessionId(undefined);
    }
  }, [cancelHomeJobLookup, canLeaveWorkspaceView, currentJobId, currentWorkspace?.id, showChat, showWorkspaceHome, workspaceView]);
  const handleGraphDirtyChange = useCallback((dirty: boolean) => {
    graphDirtyRef.current = dirty;
  }, []);
  // Jump into the Chat page for a freshly-started Graph run's bound Job. The
  // job already exists (the backend creates it on /graph/run/start), so we
  // only flip views + URL here.
  const handleGraphRunStarted = useCallback((jobId: string) => {
    setMissingJobNotice(null);
    setWorkspaceView(undefined);
    setInitialMessage(null);
    setInitialImageUrls(undefined);
    setInitialFileAttachments(undefined);
    setInitialSessionId(undefined);
    updateUrlWithJobId(jobId);
    setCurrentJobId(jobId);
    setShowChat(true);
  }, []);
  // Jump from the Stats page's "By Workspace" rows back to the matching
  // workspace's home view. We resolve the workspace from the localStorage
  // cache populated by the boot fetch — falling back to a stub when it's
  // not cached yet so the URL still updates and the next page loads it.
  const handleJumpToWorkspace = useCallback((wsId: string) => {
    if (!wsId) return;
    let target: WorkspaceInfo | undefined;
    try {
      const cached = localStorage.getItem(`workspace_${wsId}`);
      if (cached) target = JSON.parse(cached);
    } catch { /* ignore */ }
    if (!target) {
      target = { id: wsId, title: '', description: '', workdir: '' };
    }
    handleOpenWorkspaceHome(target);
  }, [handleOpenWorkspaceHome]);
  const handleSettingsChanged = useCallback(() => {
    setHomeRefreshKey((k) => k + 1);
  }, []);

  // Update document title based on current view
  useEffect(() => {
    if (showChat && currentJobId) {
      // JobChat will manage its own title
      return;
    }
    if (currentWorkspace) {
      document.title = currentWorkspace.title;
    } else {
      document.title = 'Workspace';
    }
  }, [showChat, currentJobId, currentWorkspace]);

  // Share mode: skip workspace check, go straight to job view
  if (isReadonly && currentJobId) {
    return (
      <ConnectionStatusProvider>
      <div className="app-layout">
        <div className="app-main">
          <Suspense fallback={<LazyPageFallback />}>
            <JobChat
              key={currentJobId}
              existingJobId={currentJobId}
              initialSessionId={initialSessionId}
              shareToken={shareToken}
              isReadonly
            />
          </Suspense>
        </div>
      </div>
      </ConnectionStatusProvider>
    );
  }

  const navigation = {
    onOpenSettings: handleOpenSettings,
    onOpenStats: principal?.permissions.includes(workspaceViewPermissions.stats) ? () => handleChangeWorkspaceView('stats') : undefined,
    onOpenGraph: principal?.permissions.includes(workspaceViewPermissions.graph) ? () => handleChangeWorkspaceView('graph') : undefined,
    onOpenTimers: principal?.permissions.includes(workspaceViewPermissions.timers) ? () => handleChangeWorkspaceView('timers') : undefined,
    onOpenPushMessages: principal?.permissions.includes(workspaceViewPermissions.pushMessages) ? () => handleChangeWorkspaceView('pushMessages') : undefined,
  };

  return (
    <ConnectionStatusProvider>
    <div className="app-layout">
      {(missingJobNotice || homeJobLookupError) && (
        <div className="app-missing-job-notice" role={homeJobLookupError ? 'alert' : 'status'}>
          <div className="app-job-notice-detail">
            {missingJobNotice && (
              <div data-testid="job-missing-notice">
                {t('app.jobMissingNotice', { jobId: missingJobNotice.id })} {missingJobNotice.detail}
              </div>
            )}
            {homeJobLookupError && (
              <div data-testid="home-job-load-error">{t('app.homeJobLoadFailed')}<br />{homeJobLookupError}</div>
            )}
          </div>
          <button
            type="button"
            className="app-missing-job-notice-close"
            data-testid="job-missing-notice-close"
            aria-label={t('common.close')}
            onClick={() => {
              setMissingJobNotice(null);
              setHomeJobLookupError(null);
            }}
          >
            ×
          </button>
        </div>
      )}
      {workspaceView && principal?.permissions.includes(workspaceViewPermissions[workspaceView]) ? (
        <div className="app-main">
          <HomeNavigation
            activeView={workspaceView}
            workspaceId={currentWorkspace?.id}
            workdir={currentWorkspace?.workdir}
            onBack={() => handleChangeWorkspaceView()}
            backLabel={workspaceView === 'stats' && showChat && currentJobId ? t('chat.headerActions.backToChat') : undefined}
            {...navigation}
          />
          <Suspense fallback={<LazyPageFallback />}>
            {workspaceView === 'stats' && (
              <StatsPage
                currentWorkspaceId={currentWorkspace?.id}
                onJumpToWorkspace={handleJumpToWorkspace}
                canReadAIProviders={principal.permissions.includes('ai-provider.read')}
              />
            )}
            {workspaceView === 'timers' && <TimerManagement permissions={principal.permissions} />}
            {workspaceView === 'pushMessages' && <PushMessagesPage key={principal.user.id} refreshKey={homeRefreshKey} />}
            {workspaceView === 'graph' && (
              <GraphWorkflowPage
                workspaceId={currentWorkspace?.id}
                workspaceTitle={currentWorkspace?.title}
                workspaceWorkdir={currentWorkspace?.workdir}
                onDirtyChange={handleGraphDirtyChange}
                onRunStarted={handleGraphRunStarted}
              />
            )}
          </Suspense>
        </div>
      ) : showChat && currentJobId && canReadJobs ? (
        <div className="app-main">
          <Suspense fallback={<LazyPageFallback />}>
            <JobChat
              key={currentJobId}
              existingJobId={currentJobId}
              initialMessage={initialMessage}
              initialMessageClientId={initialMessageClientId}
              initialImageUrls={initialImageUrls}
              initialFileAttachments={initialFileAttachments}
              initialWorkdir={initialWorkdir}
              initialSessionId={initialSessionId}
              initialModelId={initialModelId}
              initialAIProviderType={initialAIProviderType}
              initialAcpMode={initialAcpMode}
              initialAcpThoughtLevel={initialAcpThoughtLevel}
              workspaceId={currentWorkspace?.id}
              shareToken={shareToken}
              isReadonly={isReadonly}
              onBack={handleNewChat}
              onJobLoaded={handleJobLoaded}
              onInitialMessageAccepted={handleInitialMessageAccepted}
              onOpenSettings={navigation.onOpenSettings}
              onOpenStats={navigation.onOpenStats}
              onOpenGraph={navigation.onOpenGraph}
              onStartNewChat={handleStartNewChat}
              onSwitchWorkspaceChat={handleOpenWorkspaceHome}
              onJobNotFound={handleJobNotFound}
            />
          </Suspense>
        </div>
      ) : loadingHomeJob || (workspaceInitializing && canRestoreHomeConversation && isWorkspaceHomeUrl()) ? (
        <div className="app-main"><LazyPageFallback /></div>
      ) : (
        <div className="app-main">
          <Suspense fallback={<LazyPageFallback />}>
            <ChatPage
              onStartChat={handleStartChat}
              isInitializing={isInitializing}
              refreshKey={homeRefreshKey}
              workspaceWorkdir={currentWorkspace?.workdir}
              workspaceId={currentWorkspace?.id}
              workspaceTitle={currentWorkspace?.title}
              onSelectWorkspace={handleOpenWorkspaceHome}
              onSelectJob={handleSelectJob}
              onOpenAIProviderSettings={principal?.permissions.includes('ai-provider.manage') ? handleOpenAIProviderSettings : undefined}
              {...navigation}
            />
          </Suspense>
        </div>
      )}
      {showSettings && (
        <Settings
          initialTab={settingsInitialTab}
          workspaceId={currentWorkspace?.id}
          onClose={handleCloseSettings}
          onSettingsChanged={handleSettingsChanged}
        />
      )}
    </div>
    </ConnectionStatusProvider>
  );
}

function App() {
  const principal = useAuthPrincipal();
  const isPublicShare = !!getShareTokenFromUrl();
  const params = new URLSearchParams(window.location.search);
  const requestedView = getWorkspaceViewFromUrl();
  const canOpenRequestedView = principal?.permissions.includes('workspace.read')
    || (requestedView && principal?.permissions.includes(workspaceViewPermissions[requestedView]))
    || (!!params.get('jobId') && principal?.permissions.includes('job.read'));
  if (!isPublicShare && principal && !canOpenRequestedView) {
    const initialTab: SettingsTab = principal.permissions.includes('users.read')
      ? 'users'
      : principal.permissions.includes('roles.read') ? 'roles' : 'account';
    return (
      <div className="app-layout">
        <Settings initialTab={initialTab} onClose={() => undefined} />
      </div>
    );
  }
  return <WorkspaceApp />;
}

export default App;
