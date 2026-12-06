import type { JobSummary, ListJobsResponse } from '../hooks/useJobList';

export async function fetchLatestConversationJobId(
  workspaceId: string,
  signal: AbortSignal,
  unavailableJobId?: string,
): Promise<string | undefined> {
  const params = new URLSearchParams({ workspaceId, limit: '100', excludeScheduled: 'true' });
  const cursors = new Set<string>();
  let latest: JobSummary | undefined;

  for (;;) {
    const endpoint = `/api/v1/job/list?${params}`;
    const response = await fetch(endpoint, { signal });
    const body = await response.text();
    if (!response.ok) {
      const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
      throw new Error(`GET ${endpoint} returned HTTP ${status}\n${body}`);
    }
    let page: ListJobsResponse;
    try {
      page = JSON.parse(body) as ListJobsResponse;
    } catch (error) {
      throw new Error(`GET ${endpoint} returned invalid JSON\n${body}`, { cause: error });
    }
    if (!Array.isArray(page?.jobs)) throw new Error(`GET ${endpoint} returned an invalid job list\n${body}`);

    for (const job of page.jobs) {
      if (!job.id || job.workspaceId !== workspaceId || job.id === unavailableJobId || job.scheduleId ||
          (job.mode ?? 'interactive') !== 'interactive' || !(job.sessionCount > 0)) continue;
      if (!latest || job.updatedAt > latest.updatedAt || (job.updatedAt === latest.updatedAt && job.id < latest.id)) {
        latest = job;
      }
      // The server orders pinned jobs first. After the first eligible unpinned
      // job, the remaining jobs are all older by UpdatedAt and ID.
      if ((job.pinnedAt ?? 0) <= 0) return latest.id;
    }

    if (!page.hasMore) return latest?.id;
    if (!page.nextCursor || cursors.has(page.nextCursor)) {
      throw new Error(`GET ${endpoint} returned an invalid pagination cursor\n${body}`);
    }
    cursors.add(page.nextCursor);
    params.set('cursor', page.nextCursor);
  }
}
