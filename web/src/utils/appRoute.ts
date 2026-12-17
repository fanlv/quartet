import { migratedAgentID } from './agentMigration';

export type AgentView = 'stats' | 'timers' | 'graph' | 'pushMessages';

function query(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

export function getJobIdFromUrl(): string | undefined {
  return query().get('jobId') || undefined;
}

export function getSessionIdFromUrl(): string | undefined {
  return query().get('sessionId') || undefined;
}

export function getAgentIdFromUrl(): string | undefined {
  return query().get('agentId') || undefined;
}

export function getShareTokenFromUrl(): string | undefined {
  return query().get('shareToken') || undefined;
}

export function getAgentViewFromUrl(): AgentView | undefined {
  const view = query().get('view');
  if (view === 'stats' || view === 'timers' || view === 'graph' || view === 'pushMessages') return view;
}

export function isAgentHomeUrl(): boolean {
  const params = query();
  return !params.get('jobId') && !params.get('shareToken') && params.get('view') !== 'newConversation' && !getAgentViewFromUrl();
}

export function isGroupChatHomeUrl(): boolean {
  const params = query();
  return isAgentHomeUrl() && !params.has('agentId') && !params.get('view');
}

export function normalizeAgentUrl(): void {
  const url = new URL(window.location.href);
  const params = url.searchParams;
  const id = params.get('agentId') || params.get('workspaceId');
  if (params.get('shareToken') || (params.get('jobId') && params.get('view') !== 'graph')) {
    params.delete('agentId');
  } else if (id) {
    params.set('agentId', migratedAgentID(id));
  }
  params.delete('workspaceId');
  const { homeWorkspaceId, ...state } = window.history.state ?? {};
  if (!state.homeAgentId && typeof homeWorkspaceId === 'string') state.homeAgentId = migratedAgentID(homeWorkspaceId);
  if (url.href !== window.location.href || homeWorkspaceId) window.history.replaceState(state, '', url);
}

export function jobListEntryUrl(jobId: string, sessionId?: string): URL {
  const url = new URL(window.location.href);
  for (const key of ['view', 'sessionId', 'timerTab', 'timerScheduleId', 'timerExecutionId', 'agentId']) {
    url.searchParams.delete(key);
  }
  url.searchParams.set('jobId', jobId);
  if (sessionId) url.searchParams.set('sessionId', sessionId);
  return url;
}

export function updateUrlWithJobId(jobId: string, { homeAgentId }: { homeAgentId?: string } = {}): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('sessionId');
  url.searchParams.delete('view');
  url.searchParams.delete('agentId');
  url.searchParams.set('jobId', jobId);
  if (homeAgentId) {
    window.history.replaceState({ homeAgentId }, '', url.toString());
  } else {
    window.history.pushState({ fromGroupChat: false }, '', url.toString());
  }
}

export function updateUrlWithAgentId(agentId: string): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('jobId');
  url.searchParams.delete('sessionId');
  url.searchParams.delete('view');
  url.searchParams.set('agentId', agentId);
  window.history.pushState({}, '', url.toString());
}

export function updateUrlWithAgentView(
  view?: AgentView | 'newConversation',
  { keepJob = false, agentId }: { keepJob?: boolean; agentId?: string } = {},
): void {
  const url = new URL(window.location.href);
  if (view) url.searchParams.set('view', view);
  else url.searchParams.delete('view');
  const selectedAgentId = view === 'graph' ? getAgentIdFromUrl() : agentId;
  if (selectedAgentId) url.searchParams.set('agentId', selectedAgentId);
  else url.searchParams.delete('agentId');
  if (!keepJob) {
    for (const key of ['jobId', 'sessionId', 'timerTab', 'timerScheduleId', 'timerExecutionId']) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.delete('graphEditJob');
  if (url.href !== window.location.href) window.history.pushState(keepJob ? window.history.state : {}, '', url.href);
}
