import { lazy, Suspense, useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { HomeNavigation } from './components/HomeNavigation';
import type { CommandAction, FileAttachment, AgentSummary } from './types';
import { Settings, type SettingsTab } from './components/settings/Settings';
import { ConnectionStatusProvider } from './contexts/ConnectionStatus';
import { markBootStage, reportBootFailure } from './utils/boot';
import { prefetchSkills } from './utils/skills';
import { useAuthPrincipal } from './auth';
import { fetchLatestConversationJobId } from './api/jobs';
import type { JobSnapshotIdentity } from './hooks/useJobChat';
import { claimJobCreateIntent, clearJobCreateIntent, clearJobCreateIntentScope } from './utils/jobCreateIntent';
import {
  findMainAgent,
  forgetConversationJob,
  getLastConversationJobId,
  getLastUsedAgentId,
  loadAgentPrefs,
  registerAgentColors,
  rememberConversationJob,
  setLastUsedAgentId,
} from './utils/agent';
import {
  getJobIdFromUrl,
  getSessionIdFromUrl,
  getShareTokenFromUrl,
  getAgentIdFromUrl,
  getAgentViewFromUrl,
  isAgentHomeUrl,
  isGroupChatHomeUrl,
  jobListEntryUrl,
  normalizeAgentUrl,
  updateUrlWithJobId,
  updateUrlWithAgentId,
  updateUrlWithAgentView,
  type AgentView,
} from './utils/appRoute';
import './App.css';

const JobChat = lazy(() =>
  import('./components/JobChat').then((module) => ({ default: module.JobChat })),
);
const ChatPage = lazy(() =>
  import('./components/ChatPage').then((module) => ({ default: module.ChatPage })),
);
const GroupChatHome = lazy(() =>
  import('./components/GroupChatHome').then((module) => ({ default: module.GroupChatHome })),
);
const GraphWorkflowPage = lazy(() =>
  import('./components/GraphWorkflowPage').then((module) => ({ default: module.GraphWorkflowPage })),
);
const StatsPage = lazy(() =>
  import('./components/stats/StatsPage').then((module) => ({ default: module.StatsPage })),
);

const TimerManagement = lazy(() => import('./components/TimerManagement'));
const PushMessagesPage = lazy(() => import('./components/PushMessagesPage'));

const agentViewPermissions = {
  stats: 'stats.read',
  timers: 'schedule.read',
  graph: 'workflow.read',
  pushMessages: 'job.read',
} satisfies Record<AgentView, string>;

function LazyPageFallback() {
  const { t } = useTranslation();
  return <div className="app-lazy-loading" role="status">{t('common.loading')}</div>;
}

function agentFromCache(id?: string): AgentSummary | undefined {
  if (!id) return undefined;
  try {
    const saved = localStorage.getItem(`agent_${id}`);
    if (saved) {
      const agent = JSON.parse(saved) as AgentSummary | null;
      if (agent?.id === id) return agent;
    }
  } catch { /* ignore */ }
  return { id, title: '', description: '', workdir: '' };
}

function AgentApp() {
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
  const canRestoreHomeConversation = !isReadonly && canReadJobs && !!principal?.permissions.includes('agent.read');
  const [isInitializing, setIsInitializing] = useState(false);
  const [initialWorkdir, setInitialWorkdir] = useState<string | undefined>();
  const [initialModelId, setInitialModelId] = useState<string | undefined>();
  const [initialAIProviderType, setInitialAIProviderType] = useState<string | undefined>();
  const [initialAcpThoughtLevel, setInitialAcpThoughtLevel] = useState<string | undefined>();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>('general');
  const [agentView, setAgentView] = useState(getAgentViewFromUrl);
  const [graphAgentId, setGraphAgentId] = useState(getAgentIdFromUrl);
  const graphPageUrl = agentView === 'graph' ? window.location.href : undefined;
  const [agentInitializing, setAgentInitializing] = useState(true);
  const homeJobLookupRef = useRef<AbortController | null>(null);
  const [loadingHomeJob, setLoadingHomeJob] = useState(false);
  const [homeJobLookupError, setHomeJobLookupError] = useState<string | null>(null);
  const graphDirtyRef = useRef(false);
  const [homeRefreshKey, setHomeRefreshKey] = useState(0);
  const [missingJobNotice, setMissingJobNotice] = useState<{ id: string; detail: string } | null>(null);

  // An existing conversation gets its agent from the Job snapshot.
  const [currentAgent, setCurrentAgent] = useState<AgentSummary | undefined>(() => {
    if (isReadonly || getJobIdFromUrl()) return undefined;
    return agentFromCache(getAgentIdFromUrl() || getLastUsedAgentId());
  });

  // Warm the "/" completion skill list. Keyed on the active agent: the
  // project scope belongs to that agent's workdir, so switching agent
  // warms a different list.
  useEffect(() => {
    if (!isReadonly && principal?.permissions.includes('skills.read')) prefetchSkills(currentAgent?.id);
  }, [isReadonly, principal, currentAgent?.id]);

  const canLeaveAgentView = useCallback(() => (
    agentView !== 'graph' || !graphDirtyRef.current || window.confirm(t('graph.messages.discardUnsavedConfirm'))
  ), [agentView, t]);

  const resetInitialChat = useCallback(() => {
    setInitialMessage(null);
    initialMessageClientIdRef.current = undefined;
    setInitialMessageClientId(undefined);
    setInitialImageUrls(undefined);
    setInitialFileAttachments(undefined);
    setInitialWorkdir(undefined);
    setInitialModelId(undefined);
    setInitialAIProviderType(undefined);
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

  const showAgentHome = useCallback((agentId?: string, unavailableJobId?: string) => {
    cancelHomeJobLookup();
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
    if (!unavailableJobId) setMissingJobNotice(null);
    if (isGroupChatHomeUrl()) return;
    if (!canRestoreHomeConversation || !userId || !agentId) return;

    const openConversation = (jobId: string) => {
      updateUrlWithJobId(jobId, { homeAgentId: agentId });
      setCurrentJobId(jobId);
      setShowChat(true);
    };
    const remembered = getLastConversationJobId(userId, agentId);
    if (remembered && remembered !== unavailableJobId) {
      openConversation(remembered);
      return;
    }

    const controller = new AbortController();
    const homeUrl = window.location.href;
    homeJobLookupRef.current = controller;
    setLoadingHomeJob(true);
    // A agent switch, history navigation, or an explicit Job can take
    // over the current entry while the list is loading.
    const isCurrentEntry = () => !controller.signal.aborted && window.location.href === homeUrl;
    void fetchLatestConversationJobId(agentId, controller.signal, unavailableJobId)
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
      const nextView = getAgentViewFromUrl();
      if (graphPageUrl && nextView !== 'graph' && !canLeaveAgentView()) {
        window.history.pushState({}, '', graphPageUrl);
        return;
      }
      cancelHomeJobLookup();
      normalizeAgentUrl();
      const jobId = getJobIdFromUrl();
      const isHome = isAgentHomeUrl();
      const wsId = jobId ? undefined : getAgentIdFromUrl() || (isHome ? getLastUsedAgentId() : undefined);
      const sid = getSessionIdFromUrl();
      if (!jobId || jobId !== currentJobId) resetInitialChat();
      setMissingJobNotice(null);
      setAgentView(nextView);
      if (nextView === 'graph') setGraphAgentId(getAgentIdFromUrl());
      setCurrentJobId(jobId);
      setInitialSessionId(sid);
      setShowChat(nextView !== 'graph' && !!jobId);
      if (!jobId || jobId !== currentJobId) {
        setCurrentAgent(ws => ws?.id === wsId ? ws : agentFromCache(wsId));
      }
      if (isHome) showAgentHome(wsId);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [cancelHomeJobLookup, canLeaveAgentView, currentJobId, graphPageUrl, resetInitialChat, showAgentHome]);

  const handleSelectAgent = useCallback((ws: AgentSummary) => {
    setCurrentAgent(ws);
    localStorage.setItem(`agent_${ws.id}`, JSON.stringify(ws));
    setLastUsedAgentId(ws.id);
    updateUrlWithAgentId(ws.id);
  }, []);

  const handleOpenAgentHome = useCallback((ws: AgentSummary) => {
    handleSelectAgent(ws);
    setAgentView(undefined);
    showAgentHome(ws.id);
  }, [handleSelectAgent, showAgentHome]);

  // Resolve the current agent against the server list. The selected main
  // Agent is the fallback for first visits and for retired selections.
  useEffect(() => {
    if (isReadonly) {
      markBootStage('agent-initialization-skipped', 'public-share');
      return;
    }
    if (!principal?.permissions.includes('agent.read')) {
      markBootStage('agent-initialization-skipped', 'permission');
      return;
    }
    let cancelled = false;
    const isHomeEntry = isAgentHomeUrl();
    markBootStage('agent-initialization-start');
    (async () => {
      try {
        const res = await fetch('/api/v1/agent/list');
        const rawBody = await res.text();
        if (!res.ok) {
          const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
          throw new Error(`GET /api/v1/agent/list returned HTTP ${status}${rawBody ? `\n${rawBody}` : ''}`);
        }
        let data: { agents?: AgentSummary[] };
        try {
          data = JSON.parse(rawBody) as { agents?: AgentSummary[] };
        } catch (error) {
          throw new Error(`GET /api/v1/agent/list returned invalid JSON\n${rawBody}`, { cause: error });
        }
        const list: AgentSummary[] = data?.agents || [];
        if (cancelled) return;
        if (list.length === 0) throw new Error('GET /api/v1/agent/list returned an empty agent list');

        registerAgentColors(list);

        // Cache every agent so later lookups (e.g. agent tags on Job
        // rows) have something to show synchronously.
        for (const ws of list) {
          localStorage.setItem(`agent_${ws.id}`, JSON.stringify(ws));
        }

        if (getJobIdFromUrl()) {
          setCurrentAgent(ws => list.find(item => item.id === ws?.id) ?? ws);
          return;
        }
        const urlId = getAgentIdFromUrl();
        const found = list.find((ws) => ws.id === urlId) ?? findMainAgent(list);
        setCurrentAgent(found);
        if (!found) return;

        // Keep the resolved agent in the URL when first opening the app.
        if (!urlId && !isGroupChatHomeUrl() && getAgentViewFromUrl() !== 'graph') {
          const url = new URL(window.location.href);
          url.searchParams.set('agentId', found.id);
          window.history.replaceState(window.history.state, '', url.toString());
        }

        localStorage.setItem(`agent_${found.id}`, JSON.stringify(found));
        setLastUsedAgentId(found.id);
        if (isHomeEntry && isAgentHomeUrl()) {
          showAgentHome(found.id);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.stack || error.message : String(error);
        markBootStage('agent-initialization-failed', detail);
        reportBootFailure('AGENT_INITIALIZATION_ERROR', detail);
        console.error('[App] agent initialization failed', error);
      } finally {
        if (!cancelled) setAgentInitializing(false);
        markBootStage('agent-initialization-finished');
      }
    })();
    return () => { cancelled = true; };
  }, [isReadonly, principal, showAgentHome]);


  // Normal chat: create job then navigate
  const handleStartChat = useCallback(async (message: string, modelId: string, type: string, workdir?: string, imageUrls?: string[], fileAttachments?: FileAttachment[], acpThoughtLevel?: string) => {
    setMissingJobNotice(null);
    setIsInitializing(true);
    try {
      if (!currentAgent) throw new Error(t('settings.agent.selectMain'));
      // Web-only: agent-level default AI Provider/model takes priority over the
      // explicit selection only when the caller didn't pick anything. In this
      // handler the caller always passes AI Provider/model from the UI dropdown, so
      // agent prefs only fill in when the UI hasn't made a choice.
      const prefs = loadAgentPrefs(currentAgent.id);
      const effectiveType = type || prefs.defaultAIProvider || '';
      const effectiveModel = modelId || prefs.defaultModel || '';
      const body: Record<string, unknown> = {
        modelId: effectiveModel,
        aiProviderType: effectiveType,
        mode: 'interactive',
      };
      if (workdir) body.workdir = workdir;
      body.agentId = currentAgent.id;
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
        const detail = await response.text();
        throw new Error(detail || `HTTP ${response.status}`);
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
      setInitialAcpThoughtLevel(acpThoughtLevel);
      setShowChat(true);
      return true;
    } catch (err) {
      console.error('Failed to create job:', err);
      const msg = err instanceof Error ? err.message : String(err);
      alert(`Failed to start chat: ${msg}`);
      return false;
    } finally {
      setIsInitializing(false);
    }
  }, [currentAgent, t]);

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

  const handleStartNewChat = useCallback(() => {
    updateUrlWithAgentView('newConversation', { agentId: currentAgent?.id });
    cancelHomeJobLookup();
    setMissingJobNotice(null);
    setAgentView(undefined);
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
    setHomeRefreshKey(key => key + 1);
  }, [cancelHomeJobLookup, currentAgent?.id, resetInitialChat]);

  const handleBackFromChat = useCallback(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('timerExecutionId')) {
      if (!window.history.state?.fromGroupChat && canRestoreHomeConversation && currentAgent?.id) {
        handleStartNewChat();
        return;
      }
      for (const name of ['view', 'agentId', 'jobId', 'sessionId']) url.searchParams.delete(name);
      window.history.pushState({}, '', url);
      setAgentView(undefined);
      showAgentHome();
      return;
    }
    url.searchParams.delete('jobId');
    url.searchParams.delete('sessionId');
    url.searchParams.set('view', 'timers');
    window.history.pushState({}, '', url.toString());
    setMissingJobNotice(null);
    setAgentView('timers');
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
  }, [canRestoreHomeConversation, currentAgent?.id, handleStartNewChat, showAgentHome, resetInitialChat]);

  const handleSelectJob = useCallback((jobId: string, jobAgentId?: string, sessionId?: string) => {
    const fromGroupChat = isGroupChatHomeUrl();
    setMissingJobNotice(null);
    if (jobAgentId !== currentAgent?.id) {
      setCurrentAgent(agentFromCache(jobAgentId));
    }
    const url = jobListEntryUrl(jobId, sessionId);
    window.history.pushState({ fromGroupChat, opensLatestSession: sessionId === undefined }, '', url.href);
    resetInitialChat();
    setInitialSessionId(sessionId);
    setCurrentJobId(jobId);
    setShowChat(true);
  }, [currentAgent, resetInitialChat]);

  const clearUnavailableJob = useCallback((homeAgentId?: string) => {
    const url = new URL(window.location.href);
    url.searchParams.delete('jobId');
    url.searchParams.delete('sessionId');
    if (homeAgentId) {
      url.searchParams.set('agentId', homeAgentId);
      setCurrentAgent(agentFromCache(homeAgentId));
    }
    window.history.replaceState({}, '', url.toString());
    resetInitialChat();
    setCurrentJobId(undefined);
    setShowChat(false);
  }, [resetInitialChat]);

  const forgetUnavailableJob = useCallback((jobId: string) => {
    const homeAgentId = window.history.state?.homeAgentId as string | undefined;
    const agentId = homeAgentId || currentAgent?.id;
    const wasRemembered = userId && agentId && getLastConversationJobId(userId, agentId) === jobId;
    if (userId && agentId) forgetConversationJob(userId, agentId, jobId);
    clearUnavailableJob(homeAgentId);
    if (homeAgentId && wasRemembered) showAgentHome(homeAgentId, jobId);
  }, [clearUnavailableJob, currentAgent?.id, showAgentHome, userId]);

  const handleJobLoaded = useCallback((jobId: string, job: JobSnapshotIdentity) => {
    if (getJobIdFromUrl() !== jobId) return false;
    const homeAgentId = window.history.state?.homeAgentId as string | undefined;
    const isConversation = (job.mode ?? 'interactive') === 'interactive' && !job.scheduleId;
    if (canRestoreHomeConversation && homeAgentId && (job.id !== jobId || job.agentId !== homeAgentId || !isConversation)) {
      forgetUnavailableJob(jobId);
      return false;
    }
    if (job.id === jobId) {
      const { agentId } = job;
      setCurrentAgent(ws => ws?.id === agentId ? ws : agentFromCache(agentId));
      if (agentId) {
        setLastUsedAgentId(agentId);
        if (canRestoreHomeConversation && userId && isConversation) rememberConversationJob(userId, agentId, job.id);
      }
    }
  }, [canRestoreHomeConversation, userId, forgetUnavailableJob]);

  const handleJobNotFound = useCallback((staleJobId: string, detail: string) => {
    if (getJobIdFromUrl() !== staleJobId) return;
    forgetUnavailableJob(staleJobId);
    setMissingJobNotice({ id: staleJobId, detail });
  }, [forgetUnavailableJob]);

  const handleTaskListJobDeleted = useCallback((jobId: string) => {
    if (getJobIdFromUrl() === jobId) forgetUnavailableJob(jobId);
  }, [forgetUnavailableJob]);

  // The `/ws` command switches agent and reuses or creates an empty Job.
  // Empty Job = sessionCount === 0 (an existing job becomes non-empty
  // as soon as the first message creates a session).
  //
  // New-job AI Provider/model resolution uses agent-level preferences.
  // Workdir comes from the target agent.
  //
  // Returns the target jobId when we successfully land on a Job (reused or
  // created), or null on failure. On null the caller falls back to dropping
  // the user on the agent home.
  const reuseOrCreateJobInAgent = useCallback(async (ws: AgentSummary): Promise<string | null> => {
    // 1. Look for the latest empty Job in the target agent.
    //    Filters:
    //      - excludeScheduled=true: skip scheduled-task-triggered Jobs; users
    //        don't want /ws to drop them into a cron-owned chat
    //      - mode === 'interactive': Graph jobs own a separate lifecycle
    //      - sessionCount === 0: treat "no session created yet" as "no
    //        messages yet". This approximates an empty message list closely
    //        enough for the reuse-or-create flow.
    try {
      const res = await fetch(`/api/v1/job/list?agentId=${encodeURIComponent(ws.id)}&limit=50&excludeScheduled=true`);
      if (res.ok) {
        const data = await res.json();
        const jobs = (data?.jobs || []) as Array<{ id: string; sessionCount: number; updatedAt: number; mode?: string; scheduleId?: string }>;
        const empty = jobs
          .filter((j) => !j.scheduleId && (j.mode ?? 'interactive') === 'interactive' && (j.sessionCount || 0) === 0)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        if (empty.length > 0) {
          clearJobCreateIntentScope(`agent:${ws.id}`);
          return empty[0].id;
        }
      }
    } catch (err) {
      console.error('[reuseOrCreateJob] list failed:', err);
    }

    // 2. No empty Job — create one from agent-level preferences.
    let aiProviderType = '';
    let modelId = '';
    const acpThoughtLevel = '';
    const prefs = loadAgentPrefs(ws.id);
    if (prefs.defaultAIProvider) aiProviderType = prefs.defaultAIProvider;
    if (prefs.defaultModel) modelId = prefs.defaultModel;
    if (!aiProviderType) {
      console.error('[reuseOrCreateJob] no ai_provider_type available; configure a agent default');
      return null;
    }

    const body: Record<string, unknown> = {
      modelId,
      aiProviderType,
      mode: 'interactive',
      agentId: ws.id,
    };
    if (ws.workdir) body.workdir = ws.workdir;
    if (acpThoughtLevel) body.acpThoughtLevel = acpThoughtLevel;
    const createIntentID = claimJobCreateIntent(`agent:${ws.id}`, body);
    body.clientMessageId = createIntentID;

    try {
      const createRes = await fetch('/api/v1/job/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!createRes.ok) {
        clearJobCreateIntent(`agent:${ws.id}`, createIntentID);
        return null;
      }
      const created = await createRes.json();
      const createdJobID = created?.jobId || null;
      clearJobCreateIntent(`agent:${ws.id}`, createIntentID);
      return createdJobID;
    } catch (err) {
      console.error('[reuseOrCreateJob] create failed:', err);
      return null;
    }
  }, []);

  // Switch from `/ws` and prepare an empty Job for the next message.
  const handleSwitchAgentChat = useCallback(async (ws: AgentSummary) => {
    setIsInitializing(true);
    // Hide the current JobChat immediately. Otherwise, during the await gap the
    // old chat stays mounted while agentId prop switches → confusing UI.
    setCurrentJobId(undefined);
    setShowChat(false);
    try {
      handleSelectAgent(ws);
      const jobId = await reuseOrCreateJobInAgent(ws);
      if (jobId) {
        updateUrlWithJobId(jobId);
        setCurrentJobId(jobId);
        setShowChat(true);
        setInitialMessage(null);
        setInitialImageUrls(undefined);
        setInitialFileAttachments(undefined);
        setInitialModelId(undefined);
        setInitialAIProviderType(undefined);
        setInitialSessionId(undefined);
      } else {
        // Fallback: land on the agent home (no Job).
        const url = new URL(window.location.href);
        url.searchParams.delete('jobId');
        url.searchParams.delete('sessionId');
        // Avoid pushing a duplicate entry: handleSelectAgent already
        // pushed the agent URL.
        window.history.replaceState({}, '', url.toString());

        // Make the failure visible; otherwise the user sees the command toast
        // but doesn't understand why the chat didn't switch.
        try {
          alert('切换Agent成功，但无法创建/复用 Job，已返回首页。请稍后重试或检查服务状态。');
        } catch { /* ignore */ }
      }
    } finally {
      setIsInitializing(false);
    }
  }, [handleSelectAgent, reuseOrCreateJobInAgent]);

  // Listen for slash-command actions dispatched from the SSE handler
  // (useJobChat) and translate them into the shared public entry functions:
  //   - switch_agent → chat-page flow: switch to the agent and reuse
  //     its latest empty Job (or create one) so the next message continues in
  //     that agent's context.
  //   - bind_job        → switch to the given Job (and its agent).
  //   - new_job         → immediately create a new Job in the current
  //     agent inheriting the current Job's AI Provider/model, and navigate to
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
        if (action.type === 'switch_agent' && action.agentId) {
          const res = await fetch('/api/v1/agent/list');
          if (!res.ok) {
            notifyError(`切换Agent失败：获取Agent列表失败（HTTP ${res.status}）`);
            return;
          }
          const data = await res.json();
          const list = (data?.agents || []) as AgentSummary[];
          registerAgentColors(list);
          const ws = list.find((w) => w.id === action.agentId);
          if (!ws) {
            notifyError(`切换Agent失败：未找到Agent ${action.agentId}`);
            return;
          }
          await handleSwitchAgentChat(ws);
        } else if (action.type === 'bind_job' && action.jobId) {
          // A cross-agent `/job <raw-id>` will carry a agentId
          // different from the current one. Resolve the target agent
          // BEFORE touching URL / state — if resolution fails, abort the
          // whole switch so URL + currentAgent + localStorage cache
          // stay in sync. (Previously the URL was updated unconditionally
          // which left the footer showing the old agent name while
          // the URL pointed at a new one.)
          const crossWs = !!action.agentId && action.agentId !== currentAgent?.id;
          let targetWs: AgentSummary | undefined;
          if (crossWs) {
            const saved = localStorage.getItem(`agent_${action.agentId}`);
            if (saved) {
              try { targetWs = JSON.parse(saved); } catch { /* ignore */ }
            }
            if (!targetWs) {
              try {
                const res = await fetch('/api/v1/agent/list');
                const data = await res.json();
                const list = (data?.agents || []) as AgentSummary[];
                registerAgentColors(list);
                targetWs = list.find((w) => w.id === action.agentId);
                if (targetWs) {
                  localStorage.setItem(`agent_${targetWs.id}`, JSON.stringify(targetWs));
                }
              } catch { /* ignore */ }
            }
            if (!targetWs) {
              notifyError(`切换 Job 失败：无法解析目标Agent ${action.agentId}，已取消切换。`);
              return;
            }
            setCurrentAgent(targetWs);
            setLastUsedAgentId(targetWs.id);
          }
          updateUrlWithJobId(action.jobId);
          setCurrentJobId(action.jobId);
          setShowChat(true);
          // Clear per-session initial bundle so JobChat does a fresh load.
          setInitialMessage(null);
          setInitialImageUrls(undefined);
          setInitialFileAttachments(undefined);
          setInitialModelId(undefined);
          setInitialAIProviderType(undefined);
          setInitialSessionId(undefined);
        } else if (action.type === 'new_job') {
          // Immediately create a new Job in the current agent, inheriting
          // AI Provider/model/workdir from the current Job so the user can continue
          // doing the same kind of work in a clean conversation.
          const targetWsId = action.agentId || currentAgent?.id;
          if (!targetWsId) {
            notifyError('创建新对话失败：当前没有可用的Agent上下文。');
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
                // so the AI Provider falls back to agent preferences below.
                if (j?.firstModelId) inheritedModel = j.firstModelId;
                if (j?.workdir) inheritedWorkdir = j.workdir;
              }
            } catch (err) {
              console.error('[command-action] new_job: read current job failed:', err);
            }
          }
          // 2. Fall back to agent-level preferences if the current Job
          //    didn't surface an AI Provider (e.g. /new from a fresh empty Job).
          if (!inheritedAIProvider) {
            const prefs = loadAgentPrefs(targetWsId);
            if (prefs.defaultAIProvider) inheritedAIProvider = prefs.defaultAIProvider;
            if (!inheritedModel && prefs.defaultModel) inheritedModel = prefs.defaultModel;
          }
          const inheritedAcpThoughtLevel = '';
          if (!inheritedAIProvider) {
            notifyError('创建新对话失败：未配置默认 AI 提供商（请在设置或Agent偏好中选择默认 AI 提供商）。');
            return;
          }
          // 3. Fall back workdir to the agent workdir if the current Job
          //    didn't carry one.
          if (!inheritedWorkdir) {
            const saved = localStorage.getItem(`agent_${targetWsId}`);
            if (saved) {
              try { inheritedWorkdir = JSON.parse(saved)?.workdir || ''; } catch { /* ignore */ }
            }
          }
          // 4. Create the Job.
          const body: Record<string, unknown> = {
            modelId: inheritedModel,
            aiProviderType: inheritedAIProvider,
            mode: 'interactive',
            agentId: targetWsId,
          };
          if (inheritedWorkdir) body.workdir = inheritedWorkdir;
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
  }, [handleSelectAgent, handleSwitchAgentChat, currentAgent, currentJobId]);

  // Synchronize metadata after Settings changes. Routes without a agent
  // or conversation use the current main Agent as their default target.
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const ws = (e as CustomEvent).detail as AgentSummary | null;
      if (!ws?.id) return;
      if (currentAgent?.id === ws.id) {
        setCurrentAgent(ws);
      }
    };
    const onListUpdated = (e: Event) => {
      const list = (e as CustomEvent<AgentSummary[]>).detail;
      if (getAgentIdFromUrl() || getJobIdFromUrl()) {
        const current = list.find(agent => agent.id === currentAgent?.id);
        if (current) setCurrentAgent(current);
      } else {
        setCurrentAgent(findMainAgent(list));
      }
    };
    const fallbackToMainAgent = async () => {
      const applyWs = (ws: AgentSummary) => {
        setCurrentAgent(ws);
        setLastUsedAgentId(ws.id);
        const url = new URL(window.location.href);
        url.searchParams.set('agentId', ws.id);
        url.searchParams.delete('jobId');
        url.searchParams.delete('sessionId');
        if (!getAgentViewFromUrl()) url.searchParams.delete('view');
        window.history.replaceState({}, '', url.toString());
        if (getAgentViewFromUrl()) {
          resetInitialChat();
          setCurrentJobId(undefined);
          setShowChat(false);
        } else {
          showAgentHome(ws.id);
        }
      };
      try {
        const res = await fetch('/api/v1/agent/list');
        if (!res.ok) return;
        const data = await res.json();
        const list: AgentSummary[] = data?.agents || [];
        registerAgentColors(list);
        const found = findMainAgent(list);
        if (!found) return;
        for (const w of list) {
          localStorage.setItem(`agent_${w.id}`, JSON.stringify(w));
        }
        applyWs(found);
      } catch (err) {
        console.error('[agent-deleted] fallback fetch failed:', err);
      }
    };
    const onDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail as { id?: string } | null;
      const deletedId = detail?.id;
      if (!deletedId) return;
      if (currentAgent?.id === deletedId) {
        void fallbackToMainAgent();
      }
    };
    window.addEventListener('quartet:agent-updated', onUpdated);
    window.addEventListener('quartet:agent-list-updated', onListUpdated);
    window.addEventListener('quartet:agent-deleted', onDeleted);
    return () => {
      window.removeEventListener('quartet:agent-updated', onUpdated);
      window.removeEventListener('quartet:agent-list-updated', onListUpdated);
      window.removeEventListener('quartet:agent-deleted', onDeleted);
    };
  }, [currentAgent, resetInitialChat, showAgentHome]);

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
  const handleChangeAgentView = useCallback((view?: AgentView) => {
    if (agentView === view || !canLeaveAgentView()) return;
    cancelHomeJobLookup();

    // Statistics can also be opened from a conversation and return to it.
    const keepJob = (view ?? agentView) === 'stats' && showChat && !!currentJobId;
    updateUrlWithAgentView(view, { keepJob });
    if (view === 'graph') setGraphAgentId(getAgentIdFromUrl());
    setAgentView(view);
    setMissingJobNotice(null);
    if (!view && !keepJob) {
      showAgentHome(currentAgent?.id);
      return;
    }
    if (!keepJob) {
      setShowChat(false);
      setCurrentJobId(undefined);
      setInitialSessionId(undefined);
    }
  }, [cancelHomeJobLookup, canLeaveAgentView, currentJobId, currentAgent?.id, showChat, showAgentHome, agentView]);
  const handleGraphDirtyChange = useCallback((dirty: boolean) => {
    graphDirtyRef.current = dirty;
  }, []);
  // Jump into the Chat page for a freshly-started Graph run's bound Job. The
  // job already exists (the backend creates it on /graph/run/start), so we
  // only flip views + URL here.
  const handleGraphRunStarted = useCallback((jobId: string) => {
    setMissingJobNotice(null);
    setAgentView(undefined);
    setInitialMessage(null);
    setInitialImageUrls(undefined);
    setInitialFileAttachments(undefined);
    setInitialSessionId(undefined);
    updateUrlWithJobId(jobId);
    setCurrentAgent(undefined);
    setCurrentJobId(jobId);
    setShowChat(true);
  }, []);
  // Jump from the Stats page's "By Agent" rows back to the matching
  // agent's home view. We resolve the agent from the localStorage
  // cache populated by the boot fetch — falling back to a stub when it's
  // not cached yet so the URL still updates and the next page loads it.
  const handleJumpToAgent = useCallback((wsId: string) => {
    if (!wsId) return;
    let target: AgentSummary | undefined;
    try {
      const cached = localStorage.getItem(`agent_${wsId}`);
      if (cached) target = JSON.parse(cached);
    } catch { /* ignore */ }
    if (!target) {
      target = { id: wsId, title: '', description: '', workdir: '' };
    }
    handleOpenAgentHome(target);
  }, [handleOpenAgentHome]);
  const handleSettingsChanged = useCallback(() => {
    setHomeRefreshKey((k) => k + 1);
  }, []);

  // Update document title based on current view
  useEffect(() => {
    if (showChat && currentJobId) {
      // JobChat will manage its own title
      return;
    }
    if (currentAgent) {
      document.title = currentAgent.title;
    } else {
      document.title = 'Agent';
    }
  }, [showChat, currentJobId, currentAgent]);

  // Share mode: skip agent check, go straight to job view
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
    onOpenStats: principal?.permissions.includes(agentViewPermissions.stats) ? () => handleChangeAgentView('stats') : undefined,
    onOpenGraph: principal?.permissions.includes(agentViewPermissions.graph) ? () => handleChangeAgentView('graph') : undefined,
    onOpenTimers: principal?.permissions.includes(agentViewPermissions.timers) ? () => handleChangeAgentView('timers') : undefined,
    onOpenPushMessages: principal?.permissions.includes(agentViewPermissions.pushMessages) ? () => handleChangeAgentView('pushMessages') : undefined,
  };
  const groupChatVisible = !agentView && !showChat && isGroupChatHomeUrl();

  return (
    <ConnectionStatusProvider>
    <div className="app-layout">
      <div className={groupChatVisible ? 'app-main' : undefined} hidden={!groupChatVisible}>
        <Suspense fallback={<LazyPageFallback />}>
          <GroupChatHome active={groupChatVisible} onOpenConversation={handleSelectJob}
            refreshKey={homeRefreshKey} {...navigation} />
        </Suspense>
      </div>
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
      {agentView && principal?.permissions.includes(agentViewPermissions[agentView]) ? (
        <div className="app-main">
          <HomeNavigation
            activeView={agentView}
            workdir={agentView === 'graph' ? undefined : currentAgent?.workdir}
            terminalTarget={agentView !== 'graph' && currentAgent
              ? { agentId: currentAgent.id, workdir: currentAgent.workdir || undefined }
              : undefined}
            onBack={() => handleChangeAgentView()}
            backLabel={agentView === 'stats' && showChat && currentJobId ? t('chat.headerActions.backToChat') : undefined}
            {...navigation}
          />
          <Suspense fallback={<LazyPageFallback />}>
            {agentView === 'stats' && (
              <StatsPage
                currentAgentId={currentAgent?.id}
                onJumpToAgent={handleJumpToAgent}
                canReadAIProviders={principal.permissions.includes('ai-provider.read')}
              />
            )}
            {agentView === 'timers' && <TimerManagement permissions={principal.permissions} />}
            {agentView === 'pushMessages' && <PushMessagesPage key={principal.user.id} refreshKey={homeRefreshKey} />}
            {agentView === 'graph' && (
              <GraphWorkflowPage
                defaultAgentId={graphAgentId}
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
              opensLatestSession={window.history.state?.opensLatestSession === true}
              initialModelId={initialModelId}
              initialAIProviderType={initialAIProviderType}
              initialAcpThoughtLevel={initialAcpThoughtLevel}
              agentId={currentAgent?.id}
              agentTitle={currentAgent?.title}
              shareToken={shareToken}
              isReadonly={isReadonly}
              onBack={handleBackFromChat}
              onJobLoaded={handleJobLoaded}
              onInitialMessageAccepted={handleInitialMessageAccepted}
              onOpenSettings={navigation.onOpenSettings}
              onOpenStats={navigation.onOpenStats}
              onOpenGraph={navigation.onOpenGraph}
              onSelectJob={handleSelectJob}
              onDeleteJob={handleTaskListJobDeleted}
              onStartNewChat={handleStartNewChat}
              onSwitchAgentChat={handleOpenAgentHome}
              onJobNotFound={handleJobNotFound}
            />
          </Suspense>
        </div>
      ) : groupChatVisible ? null : loadingHomeJob || (agentInitializing && canRestoreHomeConversation && isAgentHomeUrl()) ? (
        <div className="app-main"><LazyPageFallback /></div>
      ) : (
        <div className="app-main">
          <Suspense fallback={<LazyPageFallback />}>
            <ChatPage
              onStartChat={handleStartChat}
              isInitializing={isInitializing}
              refreshKey={homeRefreshKey}
              agentWorkdir={currentAgent?.workdir}
              agentId={currentAgent?.id}
              agentTitle={currentAgent?.title}
              onSelectAgent={handleOpenAgentHome}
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
          agentId={currentAgent?.id}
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
  const requestedView = getAgentViewFromUrl();
  const canOpenRequestedView = principal?.permissions.includes('agent.read')
    || (requestedView && principal?.permissions.includes(agentViewPermissions[requestedView]))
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
  return <AgentApp />;
}

export default App;
