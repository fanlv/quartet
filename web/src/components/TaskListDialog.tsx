import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../auth';
import { useIsMobile } from '../hooks/useIsMobile';
import type { JobSummary } from '../hooks/useJobList';
import type { useTaskList } from '../hooks/useTaskList';
import type { AIProviderInfo, WorkspaceInfo } from '../types';
import { jobListEntryUrl } from '../utils/appRoute';
import { formatStatsDuration } from '../utils/statsFormat';
import { workspaceColor } from '../utils/workspace';
import { ClockIcon } from './ComposerIcons';
import { PanelDialog } from './PanelDialog';
import { TimerDialog } from './TimerDialog';
import './TaskListDialog.css';

function getJobTitle(job: JobSummary): string {
  return job.title?.trim() || '';
}

function formatJobTime(updatedAt: number, locale?: string): string {
  if (!updatedAt) return '—';
  return new Date(updatedAt).toLocaleString(locale || undefined, {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getJobDayKey(updatedAt: number): string {
  if (!updatedAt) return 'unknown';
  const date = new Date(updatedAt);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatJobDayLabel(dayKey: string, locale?: string): string {
  if (dayKey === 'unknown') return '—';
  const date = new Date(`${dayKey}T00:00:00`);
  return date.toLocaleDateString(locale || undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  });
}

const GRAPH_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="6" cy="6" r="2.5" />
    <circle cx="18" cy="6" r="2.5" />
    <circle cx="12" cy="18" r="2.5" />
    <path d="M8.2 7.5 11 15.7" />
    <path d="M15.8 7.5 13 15.7" />
    <path d="M8.5 6h7" />
  </svg>
);

const CHAT_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
  </svg>
);

function getJobIcon(job: JobSummary) {
  if (job.mode === 'graph') return GRAPH_ICON;
  return CHAT_ICON;
}

const STATUS_ICON_RUNNING = (
  <svg className="status-icon-spinning" width="18" height="18" viewBox="0 0 24 24" fill="none" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
    <path d="M12 2a10 10 0 0 1 10 10" stroke="#16a34a" />
    <path d="M12 2a10 10 0 0 0-10 10" stroke="#b7dfc1" />
    <path d="M2 12a10 10 0 0 0 10 10" stroke="#9bd3aa" />
    <path d="M22 12a10 10 0 0 1-10 10" stroke="#34d399" />
  </svg>
);

const STATUS_ICON_COMPLETED = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#dcfce7" stroke="#22c55e" strokeWidth="1.5" />
    <path d="M8 12.5l2.5 2.5 5-5" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const STATUS_ICON_FAILED = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#fee2e2" stroke="#ef4444" strokeWidth="1.5" />
    <path d="M15 9l-6 6M9 9l6 6" stroke="#dc2626" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
);

const STATUS_ICON_STOPPED = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#f3f4f6" stroke="#9ca3af" strokeWidth="1.5" />
    <rect x="8.5" y="8.5" width="7" height="7" rx="1" fill="#9ca3af" />
  </svg>
);

const STATUS_ICON_PENDING = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#fef9c3" stroke="#eab308" strokeWidth="1.5" />
    <circle cx="12" cy="12" r="1.5" fill="#a16207" />
    <path d="M12 7v4.5M12 12.5l3 1.5" stroke="#a16207" strokeWidth="2.5" strokeLinecap="round" />
  </svg>
);

const STATUS_ICON_DEFAULT = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="10" fill="#f1f5f9" stroke="#cbd5e1" strokeWidth="1.5" />
  </svg>
);

function getJobStatusIcon(status: string) {
  switch (status) {
    case 'running':
    case 'stepStopping':
    case 'sessionStopping': return STATUS_ICON_RUNNING;
    case 'completed': return STATUS_ICON_COMPLETED;
    case 'failed':
    case 'timedOut': return STATUS_ICON_FAILED;
    case 'stopped':
    case 'stepStopped':
    case 'sessionStopped': return STATUS_ICON_STOPPED;
    case 'pending':
    case 'pendingApproval':
    case 'awaitingInput':
    case 'recovering': return STATUS_ICON_PENDING;
    default: return STATUS_ICON_DEFAULT;
  }
}

interface JobHistoryRowProps {
  job: JobSummary;
  modelLabel: string | null;
  workspaceName?: string;
  onSelect: (jobId: string, workspaceId?: string) => void;
  onPin?: (e: React.MouseEvent, job: JobSummary) => void;
  onDelete?: (e: React.MouseEvent, job: JobSummary) => void;
}

const JobHistoryRow = memo(function JobHistoryRow({ job, modelLabel, workspaceName, onSelect, onPin, onDelete }: JobHistoryRowProps) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const title = getJobTitle(job) || t('home.untitledJob');
  const modeLabel = t(job.mode === 'graph' ? 'home.graphJob' : 'home.chatJob');
  const statusLabel = t([`timers.status.${job.status}`, `graph.status.${job.status}`], { defaultValue: job.status });
  const wsColor = job.workspaceId ? workspaceColor(job.workspaceId) : undefined;
  const isPinned = (job.pinnedAt ?? 0) > 0;
  const pinLabel = t(isPinned ? 'home.unpinJob' : 'home.pinJob');

  return (
    <article
      className={`home-job-history-row${job.status === 'running' ? ' running' : ''}`}
      data-testid="home-job-history-row"
      data-job-id={job.id}
      data-job-mode={job.mode || 'interactive'}
      data-job-status={job.status}
      data-pinned={isPinned ? 'true' : 'false'}
    >
      <a
        className="home-job-history-row-link"
        href={jobListEntryUrl(job.id, job.workspaceId).href}
        aria-labelledby={titleId}
        aria-describedby={`${titleId}-mode ${titleId}-status ${titleId}-metadata`}
        onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onSelect(job.id, job.workspaceId);
        }}
      >
        <span className="home-job-history-row-icon" id={`${titleId}-mode`} role="img" aria-label={modeLabel} title={modeLabel}>
          {getJobIcon(job)}
        </span>
        <span className="home-job-history-row-status-icon" id={`${titleId}-status`} role="img" aria-label={statusLabel} title={statusLabel}>
          {getJobStatusIcon(job.status)}
        </span>
        <span className="home-job-history-row-title" id={titleId} title={title}>{title}</span>
        <span className="home-job-history-row-meta" id={`${titleId}-metadata`}>
          {job.scheduleId && (
            <span className="home-job-history-row-sched" role="img" title={t('home.scheduledJob')} aria-label={t('home.scheduledJob')}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="13" r="8" />
                <path d="M12 9v4l2.5 2.5M5 3 2 6M22 6l-3-3" />
              </svg>
            </span>
          )}
          {workspaceName && (
            <span
              className="home-job-history-row-ws"
              title={workspaceName}
              style={wsColor ? ({ '--ws-color': wsColor } as React.CSSProperties) : undefined}
            >
              {workspaceName}
            </span>
          )}
          {modelLabel && <span className="home-job-history-row-model" title={modelLabel}>{modelLabel}</span>}
          <span className="home-job-history-row-time">
            <ClockIcon className="home-job-history-row-time-icon" />
            {formatJobTime(job.updatedAt, i18n.resolvedLanguage || i18n.language)}
          </span>
        </span>
      </a>
      {onPin && <button
        type="button"
        className="home-job-history-row-pin"
        onClick={event => onPin(event, job)}
        title={pinLabel}
        aria-label={pinLabel}
        data-testid="home-job-history-row-pin"
      >
        ★
      </button>}
      {onDelete && <button
        type="button"
        className="home-job-history-row-delete"
        onClick={event => onDelete(event, job)}
        title={t('sidebar.deleteJob')}
        aria-label={t('sidebar.deleteJob')}
        data-testid="home-job-history-row-delete"
      >
        ×
      </button>}
    </article>
  );
});

export function TaskListButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  const label = t('home.jobHistory');
  return (
    <button
      type="button"
      className="header-filebrowser-btn"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-haspopup="dialog"
      data-testid="task-list-button"
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1" />
      </svg>
    </button>
  );
}

interface TaskListDialogProps {
  taskList: ReturnType<typeof useTaskList>;
  workspaces: WorkspaceInfo[];
  aiProviders: AIProviderInfo[];
  currentJobId?: string;
  onSelectJob?: (jobId: string, workspaceId?: string) => void;
  onDeleteJob?: (jobId: string) => void;
}

export function TaskListDialog({ taskList, workspaces, aiProviders, currentJobId, onSelectJob, onDeleteJob }: TaskListDialogProps) {
  const { t, i18n } = useTranslation();
  const canManageJobs = useAuthPrincipal()?.permissions.includes('job.manage') ?? false;
  const isMobile = useIsMobile();
  const {
    jobs,
    hasMore: hasMoreJobs,
    isLoading: isLoadingJobs,
    isLoadingMore: isLoadingMoreJobs,
    loadMore: loadMoreJobs,
    removeJob: removeJobFromList,
    patchJob,
    dailyStats,
    cache,
    connected,
    filterWorkspaceId,
    selectWorkspaceFilter,
    close: onClose,
  } = taskList;
  const jobListScrollRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = loadMoreSentinelRef.current;
    if (!el || !hasMoreJobs || isLoadingMoreJobs || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMoreJobs();
        }
      },
      { root: jobListScrollRef.current, rootMargin: '200px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMoreJobs, isLoadingMoreJobs, loadMoreJobs]);

  const wsNameById = useMemo(() => new Map(workspaces.map((ws) => [ws.id, ws.title])), [workspaces]);

  // modelId -> human-readable name map; rebuilt only when AI Providers change.
  const modelLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const aiProvider of aiProviders) {
      const available = aiProvider.models?.availableModels;
      if (!available) continue;
      for (const m of available) {
        if (!map.has(m.modelId)) map.set(m.modelId, m.name);
      }
    }
    return map;
  }, [aiProviders]);

  const getJobModelLabel = useCallback((job: JobSummary): string | null => {
    if (!job.modelId) return null;
    const label = modelLabelMap.get(job.modelId);
    return (label ?? job.modelId).replace(/\s*\([^)]*\)\s*$/, '');
  }, [modelLabelMap]);

  const jobsByDay = useMemo(() => {
    // Pinned jobs can put entries from the same day in separate parts of the list.
    const byDay = new Map<string, JobSummary[]>();
    for (const job of jobs) {
      const dayKey = getJobDayKey(job.updatedAt);
      const items = byDay.get(dayKey);
      if (items) items.push(job);
      else byDay.set(dayKey, [job]);
    }
    return Array.from(byDay, ([dayKey, items]) => ({ dayKey, items }));
  }, [jobs]);

  const handleJobSelect = useCallback((jobId: string, workspaceId?: string) => {
    onClose();
    if (jobId !== currentJobId) onSelectJob?.(jobId, workspaceId);
  }, [currentJobId, onClose, onSelectJob]);

  const [deleteConfirm, setDeleteConfirm] = useState<{ jobId: string; title: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const handleJobDeleteClick = useCallback((e: React.MouseEvent, job: JobSummary) => {
    e.stopPropagation();
    setDeleteConfirm({ jobId: job.id, title: getJobTitle(job) || t('home.untitledJob') });
  }, [t]);

  const handleJobPinClick = useCallback(async (e: React.MouseEvent, job: JobSummary) => {
    e.stopPropagation();
    const nextPinned = !((job.pinnedAt ?? 0) > 0);
    const url = `/api/v1/job/${job.id}/pin`;
    setActionError(null);
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: nextPinned }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}\n\n${await res.text()}`);
      const data = await res.json() as { pinnedAt?: number; updatedAt?: number };
      const patch: Partial<JobSummary> = { pinnedAt: data.pinnedAt ?? 0 };
      if (typeof data.updatedAt === 'number' && data.updatedAt > 0) {
        patch.updatedAt = data.updatedAt;
      }
      patchJob(job.id, patch);
    } catch (err) {
      setActionError(`PUT ${url}\n${err instanceof Error ? err.message : String(err)}`);
    }
  }, [patchJob]);

  const handleJobDeleteConfirm = async () => {
    if (!deleteConfirm) return;
    const { jobId } = deleteConfirm;
    setDeleteConfirm(null);
    setActionError(null);
    const url = `/api/v1/job/${jobId}`;
    try {
      const res = await fetch(url, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}\n\n${await res.text()}`);
      removeJobFromList(jobId);
      onDeleteJob?.(jobId);
    } catch (err) {
      setActionError(`DELETE ${url}\n${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const showJobsLoading = connected && jobs.length === 0 && isLoadingJobs;
  const error = actionError || cache.lastError;
  return (
    <>
      <PanelDialog
        title={t('home.jobHistory')}
        onClose={onClose}
        className="home-job-list-dialog"
        testId="home-job-history"
      >
        <div className="home-job-list" data-testid="home-job-history">
          <div className="home-job-list-header">
            <span className="home-job-list-count">{t('home.jobCount', { count: jobs.length })}</span>
            {(workspaces.length > 0 || filterWorkspaceId) && (
              <label className="home-job-list-filter">
                <span>{isMobile ? t('home.filterByWorkspaceShort') : t('home.filterByWorkspace')}</span>
                <select value={filterWorkspaceId} onChange={(event) => selectWorkspaceFilter(event.target.value)}>
                  <option value="">{t('home.allWorkspaces')}</option>
                  {filterWorkspaceId && !wsNameById.has(filterWorkspaceId) && (
                    <option value={filterWorkspaceId}>{filterWorkspaceId}</option>
                  )}
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>{ws.title || ws.id}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="home-job-history-body" ref={jobListScrollRef} data-testid="home-job-history-body">
            {error && <pre className="home-job-list-error" role="alert">{error}</pre>}
            {showJobsLoading ? (
              <div className="home-job-history-empty" role="status">{t('home.loading')}</div>
            ) : jobsByDay.length === 0 && !error && (
              <div className="home-job-history-empty">
                {connected ? t('home.noJobsInWorkspace') : t('connection.cache.empty')}
              </div>
            )}
            {jobsByDay.map(group => {
              const dayStats = dailyStats[group.dayKey];
              const dayStatsLabel = dayStats && (dayStats.totalMs > 0 || dayStats.turnCount > 0)
                ? `${formatStatsDuration(dayStats.totalMs)} · ${t('home.dayStatsTurns', { count: dayStats.turnCount })}`
                : '';
              return (
                <section key={group.dayKey} className="home-job-day-group">
                  <div className="home-job-day-divider">
                    <span className="home-job-day-divider-text">{formatJobDayLabel(group.dayKey, i18n.resolvedLanguage || i18n.language)}</span>
                    {dayStatsLabel && <span className="home-job-day-divider-stats" title={dayStatsLabel}>{dayStatsLabel}</span>}
                    <span className="home-job-day-divider-count">{group.items.length}</span>
                  </div>
                  <div className="home-job-history-rows">
                    {group.items.map(job => (
                      <JobHistoryRow
                        key={job.id}
                        job={job}
                        modelLabel={getJobModelLabel(job)}
                        workspaceName={job.workspaceId ? wsNameById.get(job.workspaceId) || job.workspaceId : undefined}
                        onSelect={handleJobSelect}
                        onPin={canManageJobs ? handleJobPinClick : undefined}
                        onDelete={canManageJobs ? handleJobDeleteClick : undefined}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
            {hasMoreJobs && (
              <div className="home-job-loadmore" ref={loadMoreSentinelRef}>
                {isLoadingMoreJobs && (
                  <svg
                    className="home-job-loadmore-spinner"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-label={t('home.loading')}
                  >
                    <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                  </svg>
                )}
              </div>
            )}
          </div>
        </div>
      </PanelDialog>
      {deleteConfirm && (
        <TimerDialog
          title={t('sidebar.deleteJob')}
          compact
          busy={false}
          onClose={() => setDeleteConfirm(null)}
          onSubmit={(event) => {
            event.preventDefault();
            void handleJobDeleteConfirm();
          }}
          actions={<>
            <button type="button" className="timer-button" onClick={() => setDeleteConfirm(null)}>{t('common.cancel')}</button>
            <button type="submit" className="timer-button timer-button-destructive">{t('common.delete')}</button>
          </>}
        >
          <p>{t('home.confirmDeleteJob', { title: deleteConfirm.title })}</p>
        </TimerDialog>
      )}
    </>
  );
}
