export type WorkspaceView = 'stats' | 'timers' | 'graph' | 'pushMessages';

function query(): URLSearchParams {
  return new URLSearchParams(window.location.search);
}

export function getJobIdFromUrl(): string | undefined {
  return query().get('jobId') || undefined;
}

export function getSessionIdFromUrl(): string | undefined {
  return query().get('sessionId') || undefined;
}

export function getWorkspaceIdFromUrl(): string | undefined {
  return query().get('workspaceId') || undefined;
}

export function getShareTokenFromUrl(): string | undefined {
  return query().get('shareToken') || undefined;
}

export function getWorkspaceViewFromUrl(): WorkspaceView | undefined {
  const view = query().get('view');
  if (view === 'stats' || view === 'timers' || view === 'graph' || view === 'pushMessages') return view;
}

export function isWorkspaceHomeUrl(): boolean {
  const params = query();
  return !params.get('jobId') && !params.get('shareToken') && params.get('view') !== 'newConversation' && !getWorkspaceViewFromUrl();
}

export function jobListEntryUrl(jobId: string, workspaceId?: string): URL {
  const url = new URL(window.location.href);
  for (const key of ['view', 'sessionId', 'timerTab', 'timerScheduleId', 'timerExecutionId']) {
    url.searchParams.delete(key);
  }
  url.searchParams.set('jobId', jobId);
  if (workspaceId) url.searchParams.set('workspaceId', workspaceId);
  return url;
}

export function updateUrlWithJobId(jobId: string, { homeWorkspaceId }: { homeWorkspaceId?: string } = {}): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('sessionId');
  url.searchParams.delete('view');
  url.searchParams.set('jobId', jobId);
  if (homeWorkspaceId) {
    url.searchParams.set('workspaceId', homeWorkspaceId);
    window.history.replaceState({ homeWorkspaceId }, '', url.toString());
  } else {
    window.history.pushState({}, '', url.toString());
  }
}

export function updateUrlWithWorkspaceId(workspaceId: string): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('jobId');
  url.searchParams.delete('sessionId');
  url.searchParams.delete('view');
  url.searchParams.set('workspaceId', workspaceId);
  window.history.pushState({}, '', url.toString());
}

export function updateUrlWithWorkspaceView(
  view?: WorkspaceView | 'newConversation',
  { keepJob = false, workspaceId }: { keepJob?: boolean; workspaceId?: string } = {},
): void {
  const url = new URL(window.location.href);
  if (view) url.searchParams.set('view', view);
  else url.searchParams.delete('view');
  if (workspaceId) url.searchParams.set('workspaceId', workspaceId);
  if (!keepJob) {
    for (const key of ['jobId', 'sessionId', 'timerTab', 'timerScheduleId', 'timerExecutionId']) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.delete('graphEditJob');
  if (url.href !== window.location.href) window.history.pushState({}, '', url.href);
}
