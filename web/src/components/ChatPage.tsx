import { useState, useEffect, useRef, useCallback, useMemo, memo, useId } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { useAuthPrincipal } from '../auth';
import './ChatPage.css';
import './JobChat.css';
import './ChatInput.css';

function toImagePreviewUrl(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('data:') || path.startsWith('blob:')) return path;
  return `/api/v1/serve-file?path=${encodeURIComponent(path)}`;
}
import { DirPicker } from './DirPicker';
import { type AIProviderInfo, type FileAttachment, type WorkspaceInfo } from '../types';
import { FileMention } from './FileMention';
import { ComposerBackdrop, SlashFloater } from './SlashCompletion';
import { fileMentionPrompt } from '../utils/fileMentions';
import { slashCompletionKeyDown, useSlashCompletion } from '../utils/slashCompletion';
import { DurationBadge } from './DurationBadge';
import { TokenUsageBadge } from './TokenUsageBadge';
import { AIProviderUsageCard } from './AIProviderUsageCard';
import { SystemStatsRings } from './stats/SystemStatsRings';
import { AIProviderPicker, ModelPicker } from './AIProviderModelPicker';
import { ClockIcon, ConfigurationIcon, SendIcon } from './ComposerIcons';
import { HomeNavigation } from './HomeNavigation';
import { PanelDialog } from './PanelDialog';
import { TimerDialog } from './TimerDialog';
import { MessagePresetHistoryMenu, type SentMessageHistoryItem } from './MessagePresetHistoryMenu';
import { copyToClipboard } from '../utils/clipboard';
import { useIsMobile } from '../hooks/useIsMobile';
import { useGitBranch } from '../hooks/useGitBranch';
import { uploadChatAttachment, usePendingAttachments, type UploadedAttachment } from '../hooks/usePendingAttachments';
import { PendingAttachmentPreviews, UploadedFilePreviews } from './AttachmentPreviews';
import { useJobList, type JobSummary } from '../hooks/useJobList';
import { workspaceColor, loadWorkspacePrefs, migrateWorkspacePrefsToServer, registerWorkspaceColors, loadLastAIProviderType, LAST_AI_PROVIDER_TYPE_KEY } from '../utils/workspace';
import { relinkACPThoughtLevels, setACPConfig, type ACPConfigState, type ACPConfigTarget } from '../utils/acpConfig';
import { fetchAIProviderPrefs, resolveAIProviderDefaults, applyDefaultsToAIProvider, prefsForAIProvider, type AIProviderPrefsMap } from '../utils/aiProviderPrefs';
import { formatStatsDuration } from '../utils/statsFormat';
import { isImeComposing } from '../utils/keyboard';
import { showToast } from '../utils/toast';
import { fetchAvailableAIProviderList } from '../api/aiProviders';
import { useLocalComposerDraft } from '../hooks/useLocalComposerDraft';
import { useFileMention } from '../hooks/useFileMention';
import { useAutosizeTextarea } from '../hooks/useAutosizeTextarea';
import { useAttachmentDrop } from '../hooks/useAttachmentDrop';

type LocalSentMessage = SentMessageHistoryItem;

interface LocalSentMessagePayload {
  v: 1;
  items: LocalSentMessage[];
}

const LOCAL_SENT_MESSAGE_LIMIT = 50;

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function genLocalId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }
}

function readLocalSentMessages(storageKey: string): LocalSentMessage[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = safeJsonParse<LocalSentMessagePayload | LocalSentMessage[]>(raw);
    if (!parsed) return [];
    const items = Array.isArray(parsed)
      ? parsed
      : (parsed as LocalSentMessagePayload).v === 1 && Array.isArray((parsed as LocalSentMessagePayload).items)
      ? (parsed as LocalSentMessagePayload).items
      : [];
    return items
      .filter((it) => it && typeof it.content === 'string')
      .map((it) => ({
        id: typeof it.id === 'string' ? it.id : genLocalId(),
        ts: typeof it.ts === 'number' ? it.ts : Date.now(),
        content: String(it.content ?? ''),
        imageUrls: Array.isArray((it as LocalSentMessage).imageUrls)
          ? (it as LocalSentMessage).imageUrls!.filter((u) => typeof u === 'string')
          : undefined,
        fileAttachments: Array.isArray((it as LocalSentMessage).fileAttachments)
          ? (it as LocalSentMessage).fileAttachments!.filter((file) => file && typeof file.path === 'string' && typeof file.name === 'string')
          : undefined,
      }))
      .slice(0, LOCAL_SENT_MESSAGE_LIMIT);
  } catch {
    return [];
  }
}

function writeLocalSentMessages(storageKey: string, items: LocalSentMessage[]) {
  try {
    const payload: LocalSentMessagePayload = { v: 1, items: items.slice(0, LOCAL_SENT_MESSAGE_LIMIT) };
    localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // ignore quota / private mode failures
  }
}

function appendLocalSentMessage(storageKey: string, item: Omit<LocalSentMessage, 'id' | 'ts'> & { id?: string; ts?: number }): LocalSentMessage[] {
  const nextItem: LocalSentMessage = {
    id: item.id || genLocalId(),
    ts: item.ts || Date.now(),
    content: item.content,
    imageUrls: item.imageUrls,
    fileAttachments: item.fileAttachments,
  };
  const prev = readLocalSentMessages(storageKey);
  const next = [nextItem, ...prev].slice(0, LOCAL_SENT_MESSAGE_LIMIT);
  writeLocalSentMessages(storageKey, next);
  return next;
}

interface ChatPageProps {
  onStartChat: (message: string, modelId: string, type: string, workdir?: string, imageUrls?: string[], fileAttachments?: FileAttachment[], acpMode?: string, acpThoughtLevel?: string) => void;
  isInitializing?: boolean;
  refreshKey?: number;
  workspaceWorkdir?: string;
  workspaceId?: string;
  workspaceTitle?: string;
  // Switch the current workspace from the home page (clicking the Workspace
  // tag or picking from the filter dropdown). The page itself doesn't build a
  // new Job — it just updates the URL + currentWorkspace state via the parent.
  onSelectWorkspace?: (ws: WorkspaceInfo) => void;
  onSelectJob?: (jobId: string, workspaceId?: string) => void;
  onOpenSettings?: () => void;
  onOpenAIProviderSettings?: () => void;
  onOpenStats?: () => void;
  onOpenGraph?: () => void;
  onOpenTimers?: () => void;
  onOpenPushMessages?: () => void;
}

async function fetchAIProviderList(): Promise<{ aiProviders: AIProviderInfo[]; workdir: string; jobEnable: boolean }> {
  return fetchAvailableAIProviderList();
}

async function migrateStoredAIProviderReferences(workspaceId?: string): Promise<void> {
  try {
    const [listRes, catalogRes, workspaceRes] = await Promise.all([
      fetch('/api/v1/ai-provider/list'),
      fetch('/api/v1/ai-provider/catalog'),
      fetch('/api/v1/workspace/list'),
    ]);
    const [listData, catalogData, workspaceData] = await Promise.all([listRes.json(), catalogRes.json(), workspaceRes.json()]);
    const active = (Array.isArray(listData?.ai_provider_list) ? listData.ai_provider_list as AIProviderInfo[] : [])
      .filter((aiProvider) => aiProvider.available === true);
    const items = Array.isArray(catalogData?.aiProviders) ? catalogData.aiProviders as Array<{
      ai_provider_id: string;
      lifecycle?: string;
      deprecated?: boolean;
      definition?: { bin?: string; acp_program?: string; acp_args?: string[] };
      historical_identifiers?: Array<{ value?: string }>;
    }> : [];
    const byIdentifier = new Map<string, string>();
    for (const aiProvider of active) {
      byIdentifier.set(aiProvider.ai_provider_id, aiProvider.ai_provider_id);
      byIdentifier.set(aiProvider.type, aiProvider.ai_provider_id);
    }
    for (const item of items) {
      if (item.lifecycle !== 'active' || item.deprecated) continue;
      byIdentifier.set(item.ai_provider_id, item.ai_provider_id);
      if (item.definition?.bin) byIdentifier.set(item.definition.bin, item.ai_provider_id);
      if (item.definition?.acp_program) {
        const command = [item.definition.acp_program, ...(item.definition.acp_args || [])].join(' ');
        byIdentifier.set(command, item.ai_provider_id);
      }
      for (const historical of item.historical_identifiers || []) {
        if (historical.value) byIdentifier.set(historical.value, item.ai_provider_id);
      }
    }
    const resolve = (value: string) => byIdentifier.get(value);
    const modelBelongsToAIProvider = (aiProviderID: string, modelID: string) => {
      const aiProvider = active.find((candidate) => candidate.ai_provider_id === aiProviderID);
      return !!aiProvider?.models?.availableModels.some((model) => model.modelId === modelID);
    };
    const last = loadLastAIProviderType();
    if (last) {
      const migrated = resolve(last);
      if (migrated) localStorage.setItem(LAST_AI_PROVIDER_TYPE_KEY, migrated);
      else localStorage.removeItem(LAST_AI_PROVIDER_TYPE_KEY);
    }
    const workspaceIds = new Set<string>();
    if (workspaceId) workspaceIds.add(workspaceId);
    for (const workspace of Array.isArray(workspaceData?.workspaces) ? workspaceData.workspaces : []) {
      if (typeof workspace?.id === 'string' && workspace.id) workspaceIds.add(workspace.id);
    }
    await Promise.all([...workspaceIds].map(async (id) => {
      await migrateWorkspacePrefsToServer(id, resolve, modelBelongsToAIProvider);
    }));
  } catch (err) {
    console.warn('[ai-provider-migration] stored reference migration failed:', err);
  }
}

type JobInfo = JobSummary;

// ---- Pure helpers (module-scope so they're stable references) ----

function getJobTitle(job: JobInfo): string {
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

function getJobIcon(job: JobInfo) {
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

// ---- Memoized job history row ----

interface JobHistoryRowProps {
  job: JobInfo;
  modelLabel: string | null;
  workspaceName?: string;
  onSelect: (jobId: string, workspaceId?: string) => void;
  onPin?: (e: React.MouseEvent, job: JobInfo) => void;
  onDelete?: (e: React.MouseEvent, job: JobInfo) => void;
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
  const jobUrl = new URL(window.location.href);
  jobUrl.searchParams.delete('sessionId');
  jobUrl.searchParams.delete('view');
  jobUrl.searchParams.set('jobId', job.id);
  if (job.workspaceId) jobUrl.searchParams.set('workspaceId', job.workspaceId);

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
        href={jobUrl.toString()}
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

export function ChatPage({ onStartChat, isInitializing, refreshKey, workspaceWorkdir, workspaceId, workspaceTitle, onSelectWorkspace, onSelectJob, onOpenSettings, onOpenAIProviderSettings, onOpenStats, onOpenGraph, onOpenTimers, onOpenPushMessages }: ChatPageProps) {
  const principal = useAuthPrincipal();
  const canReadJobs = principal?.permissions.includes('job.read') ?? false;
  const canExecuteJobs = principal?.permissions.includes('job.execute') ?? false;
  const canReadAIProviders = principal?.permissions.includes('ai-provider.read') ?? false;
  const canReadConfig = principal?.permissions.includes('config.read') ?? false;
  const canManageJobs = principal?.permissions.includes('job.manage') ?? false;
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const canWriteFiles = principal?.permissions.includes('file.write') ?? false;
  const canReadStats = principal?.permissions.includes('stats.read') ?? false;
  const { connected } = useConnectionStatus();
  const { t, i18n } = useTranslation();
  const localDraftStorageKey = principal
    ? `quartet:composer_draft:home:${encodeURIComponent(principal.user.id)}:${encodeURIComponent(workspaceId || 'default')}`
    : null;
  const [composerDraft, setComposerDraft, clearComposerDraft] = useLocalComposerDraft(localDraftStorageKey, {
    // Each workspace still keeps its own draft. Switching onto a workspace with
    // nothing stored must not blank text the user already typed.
    keepDraftWhenStoredEmpty: true,
  });
  const input = composerDraft.text;
  const pickedImageUrls = composerDraft.imageUrls;
  const pickedFileAttachments = composerDraft.fileAttachments;
  const setInput = useCallback((text: string) => {
    setComposerDraft((current) => ({ ...current, text }));
  }, [setComposerDraft]);
  const setPickedImageUrls = useCallback((update: string[] | ((current: string[]) => string[])) => {
    setComposerDraft((current) => ({
      ...current,
      imageUrls: typeof update === 'function' ? update(current.imageUrls) : update,
    }));
  }, [setComposerDraft]);
  const setPickedFileAttachments = useCallback((update: FileAttachment[] | ((current: FileAttachment[]) => FileAttachment[])) => {
    setComposerDraft((current) => ({
      ...current,
      fileAttachments: typeof update === 'function' ? update(current.fileAttachments) : update,
    }));
  }, [setComposerDraft]);
  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [aiProvidersLoaded, setAIProvidersLoaded] = useState(false);
  const [acpConfigError, setAcpConfigError] = useState<string | null>(null);
  const [aiProviderPrefs, setAIProviderPrefs] = useState<AIProviderPrefsMap>({});
  const [workdir, setWorkdir] = useState('');
  const [showDirPicker, setShowDirPicker] = useState(false);
  const [jobEnable, setJobEnable] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [showModeDropdown, setShowModeDropdown] = useState(false);
  const [showThoughtLevelDropdown, setShowThoughtLevelDropdown] = useState(false);
  const modeDropdownRef = useRef<HTMLDivElement>(null);
  const thoughtLevelDropdownRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handleAttachmentUploaded = useCallback((attachment: UploadedAttachment) => {
    if (attachment.isImage) {
      setPickedImageUrls((current) => current.includes(attachment.path) ? current : [...current, attachment.path]);
      return;
    }
    const { isImage: _isImage, ...fileAttachment } = attachment;
    setPickedFileAttachments((current) => current.some((file) => file.path === fileAttachment.path)
      ? current
      : [...current, fileAttachment]);
  }, [setPickedFileAttachments, setPickedImageUrls]);
  const { pendingAttachments, addAttachments, removeAttachment, clearAttachments } = usePendingAttachments(
    uploadChatAttachment,
    handleAttachmentUploaded,
  );
  const isMobile = useIsMobile();
  // Local cache of "sent" messages (recorded on click send, regardless of server success/failure)
  const localHistoryStorageKey = `quartet:sent_history:${workspaceId || 'default'}`;
  const [historyItems, setHistoryItems] = useState<LocalSentMessage[]>(() => readLocalSentMessages(localHistoryStorageKey));
  const historyCursorRef = useRef<number | null>(null);
  const historyDraftRef = useRef<{ input: string; pickedImageUrls: string[]; pickedFileAttachments: FileAttachment[] } | null>(null);

  useEffect(() => {
    // When switching workspace, load the corresponding history.
    setHistoryItems(readLocalSentMessages(localHistoryStorageKey));
    historyCursorRef.current = null;
    historyDraftRef.current = null;
  }, [localHistoryStorageKey]);

  useEffect(() => {
    clearAttachments();
  }, [localDraftStorageKey, clearAttachments]);

  // Job History filter: when set, /api/v1/job/list is called with a specific
  // workspaceId so the list shows only that workspace's jobs. Empty string =
  // all workspaces (the default).
  const [filterWorkspaceId, setFilterWorkspaceId] = useState<string>(() => {
    try { return localStorage.getItem('home_filter_workspace_id') || ''; } catch { return ''; }
  });
  useEffect(() => {
    try { localStorage.setItem('home_filter_workspace_id', filterWorkspaceId); } catch { /* ignore */ }
  }, [filterWorkspaceId]);

  const [allWorkspaces, setAllWorkspaces] = useState<WorkspaceInfo[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/v1/workspace/list');
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const list = (data?.workspaces || []) as WorkspaceInfo[];
        registerWorkspaceColors(list);
        setAllWorkspaces(list);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, [refreshKey]);
  // Keep the workspace list in sync with edits made in the Settings panel
  // without relying on the refreshKey round-trip (Settings modal only bumps
  // the key through onSettingsChanged for general settings).
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const ws = (e as CustomEvent).detail as WorkspaceInfo | null;
      if (!ws?.id) return;
      registerWorkspaceColors([ws]);
      setAllWorkspaces((prev) => {
        const idx = prev.findIndex((w) => w.id === ws.id);
        if (idx < 0) return [...prev, ws];
        const next = prev.slice();
        next[idx] = { ...next[idx], ...ws };
        return next;
      });
    };
    const onDeleted = (e: Event) => {
      const detail = (e as CustomEvent).detail as { id?: string } | null;
      if (!detail?.id) return;
      setAllWorkspaces((prev) => prev.filter((w) => w.id !== detail.id));
    };
    const onListUpdated = (e: Event) => {
      const list = (e as CustomEvent).detail as WorkspaceInfo[] | null;
      if (!Array.isArray(list)) return;
      registerWorkspaceColors(list);
      setAllWorkspaces(list);
    };
    window.addEventListener('quartet:workspace-updated', onUpdated);
    window.addEventListener('quartet:workspace-deleted', onDeleted);
    window.addEventListener('quartet:workspace-list-updated', onListUpdated);
    return () => {
      window.removeEventListener('quartet:workspace-updated', onUpdated);
      window.removeEventListener('quartet:workspace-deleted', onDeleted);
      window.removeEventListener('quartet:workspace-list-updated', onListUpdated);
    };
  }, []);

  // Footer workspace-tag switcher state. Mirrors the chat-page ChatInput
  // behavior so the "Workspace(name) : path" row in the home compose area is
  // itself a clickable switcher (not just a viewer).
  const [wsSwitchOpen, setWsSwitchOpen] = useState(false);
  const wsSwitchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!wsSwitchOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (!wsSwitchRef.current?.contains(e.target as Node)) setWsSwitchOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [wsSwitchOpen]);
  const canSwitchWorkspaceInFooter = !!(onSelectWorkspace && allWorkspaces.length > 0);
  // Current git branch of the home compose workdir, shown in the workspace tag.
  const gitBranch = useGitBranch(workdir, canReadFiles);

  const wsNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const ws of allWorkspaces) m.set(ws.id, ws.title);
    return m;
  }, [allWorkspaces]);

  // Header-adjacent home data state
  const {
    jobs,
    hasMore: hasMoreJobs,
    isLoading: isLoadingJobs,
    isLoadingMore: isLoadingMoreJobs,
    cache: jobListCache,
    loadMore: loadMoreJobs,
    removeJob: removeJobFromList,
    patchJob,
    dailyStats,
  } = useJobList({
    workspaceId: filterWorkspaceId || undefined,
    excludeScheduled: true,
    disabled: !canReadJobs || !connected,
    refreshKey,
  });
  const [jobListOpen, setJobListOpen] = useState(false);
  const jobListScrollRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = loadMoreSentinelRef.current;
    if (!el || !hasMoreJobs || isLoadingMoreJobs || !jobListOpen) return;
    if (typeof IntersectionObserver === 'undefined') return;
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
  }, [hasMoreJobs, isLoadingMoreJobs, jobListOpen, loadMoreJobs]);

  const composerLocked = isInitializing || !jobEnable || !connected;
  const fileMention = useFileMention({
    source: input,
    setSource: setInput,
    textareaRef,
    workdir: canReadFiles && !composerLocked ? workdir : undefined,
  });
  useAutosizeTextarea(textareaRef, fileMention.text);

  // Slash ("/") completion on the home page: skills only (built-in commands
  // like /workspace operate on an existing chat), plus the skill-name chip
  // highlight backdrop. Shared with ChatInput — see SlashCompletion.tsx.
  const {
    slashPrefix,
    slashItems,
    slashActiveIdx,
    setSlashActiveIdx,
    updateSlash,
    applySlashItem,
    closeSlash,
    skillNameSet,
    imeComposing,
    compositionHandlers,
  } = useSlashCompletion({ setInput, textareaRef, includeCommands: false, workspaceId });
  const backdropRef = useRef<HTMLDivElement>(null);
  const handleImageSelect = useCallback(async (files: FileList | null) => {
    await addAttachments(files);
  }, [addAttachments]);
  const homeAttachmentDropDisabled = !canWriteFiles || composerLocked;
  const { isDraggingAttachment, attachmentDropHandlers } = useAttachmentDrop(
    addAttachments,
    homeAttachmentDropDisabled,
  );

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    if (!canWriteFiles) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      const dt = new DataTransfer();
      imageFiles.forEach((f) => dt.items.add(f));
      handleImageSelect(dt.files);
    }
  }, [canWriteFiles, handleImageSelect]);

  const loadedAIProviderRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!canExecuteJobs || !canReadAIProviders) {
      loadedAIProviderRequest.current = null;
      setAIProviders([]);
      setAIProvidersLoaded(true);
      setJobEnable(false);
      return;
    }
    const request = JSON.stringify([workspaceId, workspaceWorkdir, canReadConfig, refreshKey]);
    if (!connected || loadedAIProviderRequest.current === request) return;
    let cancelled = false;
    setAIProvidersLoaded(false);
    void migrateStoredAIProviderReferences(workspaceId)
      .then(() => Promise.all([fetchAIProviderList(), canReadConfig ? fetchAIProviderPrefs() : Promise.resolve({})]))
      .then(([{ aiProviders: list, workdir: wd, jobEnable: je }, prefsMap]) => {
      if (cancelled) return;
      loadedAIProviderRequest.current = request;
      setJobEnable(je);
      setAIProviderPrefs(prefsMap);
      setAcpConfigError(null);

      // When a workspace is active, stick with its workdir (even if it hasn't
      // been hydrated yet — the server fills it from the workspace record on
      // Job create). Falling back to the API default here would display and
      // submit the wrong directory during the hydration window for
      // direct-link / cold-start navigations.
      setWorkdir(workspaceId ? (workspaceWorkdir || '') : wd);

      if (list.length > 0) {
        // Workspace-level default AI Provider/model takes priority over the last
        // globally-used AI Provider. This is the only path that creates a Job from
        // the home page, so we must consume prefs here — App.handleStartChat's
        // fallback never triggers because this surface always passes a
        // non-empty AI Provider/model down.
        const prefs = loadWorkspacePrefs(workspaceId);
        const savedType = loadLastAIProviderType();

        const pickIdx = (t: string | undefined | null) => {
          if (!t) return -1;
          return list.findIndex((a) => a.type === t);
        };

        let idx = pickIdx(prefs.defaultAIProvider);
        if (idx < 0) idx = pickIdx(savedType);
        if (idx < 0) idx = 0;

        // Resolve the picked AI Provider's starting model/mode/thought_level via the
        // shared resolver: workspace default model > per-ai-provider default >
        // first available. Per-ai-provider defaults replace the old opus auto-pick;
        // a stale saved default falls back to the first entry. Does not persist
        // — per-ai-provider choice is reset each mount by design.
        const nextList = list.map((a, i) => {
          if (i !== idx) return a;
          const resolved = resolveAIProviderDefaults(a, prefsForAIProvider(prefsMap, a), { workspaceDefaultModel: prefs.defaultModel });
          return applyDefaultsToAIProvider(a, resolved);
        });
        const selected = nextList[idx];
        const selectedModelId = selected.models?.currentModelId;
        setAIProviders(nextList);
        setSelectedIndex(idx);
        if (selectedModelId) {
          void relinkACPThoughtLevels(selected.type, selectedModelId).then((state) => {
            if (cancelled) return;
            let thoughtLevels = state;
            const preferred = prefsForAIProvider(prefsMap, selected)?.default_thought_level;
            if (preferred && thoughtLevels.availableThoughtLevels.some((level) => level.id === preferred)) {
              thoughtLevels = { ...thoughtLevels, currentThoughtLevelId: preferred };
            }
            setAIProviders((prev) => prev.map((aiProvider, aiProviderIndex) =>
              aiProviderIndex === idx && aiProvider.type === selected.type && aiProvider.models?.currentModelId === selectedModelId
                ? { ...aiProvider, thoughtLevels }
                : aiProvider
            ));
          }).catch((err) => {
            if (cancelled) return;
            const msg = err instanceof Error ? err.message : String(err);
            setAcpConfigError(msg);
            console.error('[ChatPage] refresh initial ACP thought levels failed:', err);
          });
        }
      } else {
        setAIProviders(list);
      }
      setAIProvidersLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setAIProviders([]);
        setJobEnable(false);
        setAcpConfigError(message);
        setAIProvidersLoaded(true);
        console.error('Failed to fetch AI Provider list:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [canExecuteJobs, canReadAIProviders, canReadConfig, connected, refreshKey, workspaceWorkdir, workspaceId]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Don't close dropdowns when clicking inside mobile portal overlays
      if (target.closest?.('.mobile-dropdown-overlay')) return;

      if (modeDropdownRef.current && !modeDropdownRef.current.contains(target)) {
        setShowModeDropdown(false);
      }
      if (thoughtLevelDropdownRef.current && !thoughtLevelDropdownRef.current.contains(target)) {
        setShowThoughtLevelDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const selectedAIProvider = aiProviders[selectedIndex] ?? null;

  // Switch to an AI Provider and apply its per-ai-provider defaults (model/mode/thought).
  // Manual switch uses per-ai-provider defaults only (no workspace-model override) so
  // the user's explicit AI Provider choice drives the model; stale defaults fall back
  // to the first available entry via resolveAIProviderDefaults.
  const handleSelectAIProvider = (id: string) => {
    const idx = aiProviders.findIndex(aiProvider => (aiProvider.ai_provider_id || aiProvider.type) === id);
    if (idx === -1) return;
    const aiProvider = aiProviders[idx];
    setSelectedIndex(idx);
    const resolved = resolveAIProviderDefaults(aiProvider, prefsForAIProvider(aiProviderPrefs, aiProvider));
    // Switching AI Provider type must not reset that AI Provider's cached mode. Mode is
    // independent from the model-linked thought-level refresh and changes only
    // through the explicit mode selector.
    const selected = applyDefaultsToAIProvider(aiProvider, {
      modelId: resolved.modelId,
      thoughtLevelId: resolved.thoughtLevelId,
    });
    setAIProviders((prev) => prev.map((a, i) => i === idx ? selected : a));
    localStorage.setItem(LAST_AI_PROVIDER_TYPE_KEY, aiProvider.type);
    const selectedModelId = selected.models?.currentModelId;
    if (!selectedModelId) return;

    setAcpConfigError(null);
    void relinkACPThoughtLevels(selected.type, selectedModelId).then((state) => {
      let thoughtLevels = state;
      const preferred = prefsForAIProvider(aiProviderPrefs, selected)?.default_thought_level;
      if (preferred && state.availableThoughtLevels.some((level) => level.id === preferred)) {
        thoughtLevels = { ...state, currentThoughtLevelId: preferred };
      }
      setAIProviders((prev) => prev.map((a, i) =>
        i === idx && a.type === selected.type && a.models?.currentModelId === selectedModelId
          ? { ...a, thoughtLevels }
          : a
      ));
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setAcpConfigError(msg);
      console.error('[ChatPage] refresh selected ACP thought levels failed:', err);
    });
  };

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

  const getJobModelLabel = useCallback((job: JobInfo): string | null => {
    if (!job.modelId) return null;
    const label = modelLabelMap.get(job.modelId);
    return (label ?? job.modelId).replace(/\s*\([^)]*\)\s*$/, '');
  }, [modelLabelMap]);

  const jobsByDay = useMemo(() => {
    // Group by dayKey using a Map so jobs sharing a date collapse into a
    // single group even when they aren't contiguous. The list is sorted by
    // createdAt, but the dayKey is derived from updatedAt, so a job created
    // yesterday but touched today can land between today's entries and cause
    // two groups with the same dayKey — which triggers React's duplicate-key
    // warning on the <section key={dayKey}>.
    //
    // Note: jobs here are already filtered server-side — useJobList sends
    // `excludeScheduled` to /api/v1/job/list, so each page stays full even
    // when the workspace is dominated by scheduled-task jobs.
    const byDay = new Map<string, JobInfo[]>();
    for (const job of jobs) {
      const dayKey = getJobDayKey(job.updatedAt);
      const items = byDay.get(dayKey);
      if (items) items.push(job);
      else byDay.set(dayKey, [job]);
    }
    return Array.from(byDay, ([dayKey, items]) => ({ dayKey, items }));
  }, [jobs]);

  const handleJobSelect = useCallback((jobId: string, workspaceId?: string) => {
    setJobListOpen(false);
    onSelectJob?.(jobId, workspaceId);
  }, [onSelectJob]);

  const [deleteConfirm, setDeleteConfirm] = useState<{ jobId: string; title: string } | null>(null);

  const handleJobDeleteClick = useCallback((e: React.MouseEvent, job: JobInfo) => {
    e.stopPropagation();
    setDeleteConfirm({ jobId: job.id, title: getJobTitle(job) || t('home.untitledJob') });
  }, [t]);

  const handleJobPinClick = useCallback(async (e: React.MouseEvent, job: JobInfo) => {
    e.stopPropagation();
    const nextPinned = !((job.pinnedAt ?? 0) > 0);
    try {
      const res = await fetch(`/api/v1/job/${job.id}/pin`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: nextPinned }),
      });
      if (!res.ok) return;
      const data = await res.json() as { pinnedAt?: number; updatedAt?: number };
      const patch: Partial<JobInfo> = { pinnedAt: data.pinnedAt ?? 0 };
      if (typeof data.updatedAt === 'number' && data.updatedAt > 0) {
        patch.updatedAt = data.updatedAt;
      }
      patchJob(job.id, patch);
    } catch (err) {
      console.error('Failed to update job pin:', err);
    }
  }, [patchJob]);

  const handleJobDeleteConfirm = async () => {
    if (!deleteConfirm) return;
    const { jobId } = deleteConfirm;
    setDeleteConfirm(null);
    try {
      const res = await fetch(`/api/v1/job/${jobId}`, { method: 'DELETE' });
      if (res.ok) {
        removeJobFromList(jobId);
      }
    } catch (err) {
      console.error('Failed to delete job:', err);
    }
  };

  // applyACPConfig pushes a Home (session-less) config switch to the backend
  // and merges the refreshed selector lists back into the AI Provider at idx. The
  // For model switches, only the model is replayed: mode / thought_level may
  // belong to the previous model and must not poison the relink request. On
  // failure it clears the optimistic pick via rollback and surfaces the error.
  const applyACPConfig = useCallback(
    async (
      target: ACPConfigTarget,
      idx: number,
      change: { model?: string; mode?: string; thoughtLevel?: string },
      rollback: () => void,
    ) => {
      const aiProvider = aiProviders[idx];
      if (!aiProvider) return;
      setAcpConfigError(null);
      try {
        const state: ACPConfigState = await setACPConfig({
          target,
          aiProviderType: aiProvider.type,
          model: change.model ?? aiProvider.models?.currentModelId,
          mode: target === 'model' ? undefined : change.mode ?? aiProvider.modes?.currentModeId,
          thoughtLevel: target === 'model' ? undefined : change.thoughtLevel ?? aiProvider.thoughtLevels?.currentThoughtLevelId,
        });
        // Merge only the lists the backend refreshed; keep current ones for
        // the nil lists (mode switches return none).
        setAIProviders((prev) => prev.map((a, i) =>
          i === idx
            ? {
                ...a,
                models: state.models ?? a.models,
                modes: state.modes ?? a.modes,
                thoughtLevels: target === 'model' ? state.thoughtLevels : state.thoughtLevels ?? a.thoughtLevels,
              }
            : a
        ));
      } catch (err) {
        rollback();
        const msg = err instanceof Error ? err.message : String(err);
        setAcpConfigError(msg);
        console.error(`[ChatPage] set ACP ${target} failed:`, err);
      }
    },
    [aiProviders],
  );

  const handleSelectModel = useCallback((modelId: string) => {
    const aiProvider = aiProviders[selectedIndex];
    if (!aiProvider?.models) return;
    const prevModelId = aiProvider.models.currentModelId;
    if (modelId === prevModelId) return;
    // Optimistic: reflect the pick immediately, then push it to a throwaway
    // ACP session and merge back the refreshed (linked) lists. Roll back on
    // failure so the dropdown never shows a selection the AI Provider rejected.
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedIndex && a.models
        ? { ...a, models: { ...a.models, currentModelId: modelId } }
        : a
    ));
    void applyACPConfig('model', selectedIndex, { model: modelId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedIndex && a.models
          ? { ...a, models: { ...a.models, currentModelId: prevModelId } }
          : a
      ));
    });
  }, [aiProviders, selectedIndex, applyACPConfig]);

  const handleSelectMode = useCallback((modeId: string) => {
    const aiProvider = aiProviders[selectedIndex];
    if (!aiProvider?.modes) return;
    const prevModeId = aiProvider.modes.currentModeId;
    if (modeId === prevModeId) return;
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedIndex && a.modes
        ? { ...a, modes: { ...a.modes, currentModeId: modeId } }
        : a
    ));
    void applyACPConfig('mode', selectedIndex, { mode: modeId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedIndex && a.modes
          ? { ...a, modes: { ...a.modes, currentModeId: prevModeId } }
          : a
      ));
    });
  }, [aiProviders, selectedIndex, applyACPConfig]);

  const handleSelectThoughtLevel = useCallback((thoughtLevelId: string) => {
    const aiProvider = aiProviders[selectedIndex];
    if (!aiProvider?.thoughtLevels) return;
    const prevLevelId = aiProvider.thoughtLevels.currentThoughtLevelId;
    if (thoughtLevelId === prevLevelId) return;
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedIndex && a.thoughtLevels
        ? { ...a, thoughtLevels: { ...a.thoughtLevels, currentThoughtLevelId: thoughtLevelId } }
        : a
    ));
    void applyACPConfig('thoughtLevel', selectedIndex, { thoughtLevel: thoughtLevelId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedIndex && a.thoughtLevels
          ? { ...a, thoughtLevels: { ...a.thoughtLevels, currentThoughtLevelId: prevLevelId } }
          : a
      ));
    });
  }, [aiProviders, selectedIndex, applyACPConfig]);

  const handleSelectDir = () => {
    setShowDirPicker(true);
  };

  const handleDirConfirm = (dir: string) => {
    setWorkdir(dir);
    setShowDirPicker(false);
  };

  const handleSubmit = () => {
    const hasContent = input.trim() || pendingAttachments.length > 0 || pickedImageUrls.length > 0 || pickedFileAttachments.length > 0;
    const allUploaded = pendingAttachments.every((attachment) => attachment.uploaded && !attachment.uploading);
    if (!hasContent || isInitializing || !selectedAIProvider || !jobEnable) return;
    if (pendingAttachments.length > 0 && !allUploaded) {
      const failedUpload = pendingAttachments.find((attachment) => attachment.error)?.error;
      if (failedUpload) showToast(t('chat.attachmentUploadFailed', { error: failedUpload }));
      return;
    }

    const uploaded = pendingAttachments.map((attachment) => attachment.uploaded).filter((attachment): attachment is UploadedAttachment => !!attachment);
    const imageUrls = [...pickedImageUrls, ...uploaded.filter((attachment) => attachment.isImage).map((attachment) => attachment.path)];
    const fileAttachments = [
      ...pickedFileAttachments,
      ...uploaded.filter((attachment) => !attachment.isImage).map(({ isImage: _isImage, ...attachment }) => attachment),
    ];
    const contentToSend = fileMentionPrompt(input, fileMention.mentions).trim() || (fileAttachments.length > 0 ? '[file]' : '[image]');

    // Record locally on send click, regardless of server result.
    const nextHistory = appendLocalSentMessage(localHistoryStorageKey, {
      content: input.trim() || contentToSend,
      imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
      fileAttachments: fileAttachments.length > 0 ? fileAttachments : undefined,
    });
    setHistoryItems(nextHistory);

    clearComposerDraft();
    onStartChat(
      contentToSend,
      selectedAIProvider.models?.currentModelId || selectedAIProvider.model_id,
      selectedAIProvider.type,
      workdir || undefined,
      imageUrls.length > 0 ? imageUrls : undefined,
      fileAttachments.length > 0 ? fileAttachments : undefined,
      selectedAIProvider.modes?.currentModeId,
      selectedAIProvider.thoughtLevels?.currentThoughtLevelId,
    );
    clearAttachments();
    fileMention.close();
    closeSlash();
    historyCursorRef.current = null;
    historyDraftRef.current = null;
  };

  const handleRemovePickedImage = useCallback((url: string) => {
    setPickedImageUrls((prev) => prev.filter((u) => u !== url));
  }, [setPickedImageUrls]);

  const handleRemovePickedFile = useCallback((path: string) => {
    setPickedFileAttachments((previous) => previous.filter((file) => file.path !== path));
  }, [setPickedFileAttachments]);

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const { value, selectionStart } = e.currentTarget;
    const mentionActive = fileMention.update(value, selectionStart, (e.nativeEvent as InputEvent).inputType);
    // Any manual edits exit history navigation.
    historyCursorRef.current = null;
    historyDraftRef.current = null;
    updateSlash(value, mentionActive);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Ignore Enter during IME composition (CJK input methods)
    if (isImeComposing(e)) return;
    // Slash completion navigation takes priority over plain Enter.
    if (slashCompletionKeyDown(e, slashItems, slashActiveIdx, setSlashActiveIdx, applySlashItem, closeSlash)) {
      return;
    }
    if (fileMention.keyDown(e)) return;

    // Local sent-message history navigation (home page):
    // ArrowUp when empty recalls previous; ArrowDown restores draft.
    if (slashPrefix == null && !fileMention.open && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const textarea = e.currentTarget;
      const selStart = textarea.selectionStart ?? 0;
      const selEnd = textarea.selectionEnd ?? 0;
      const caretAtStart = selStart === 0 && selEnd === 0;
      const cursor = historyCursorRef.current;
      const allowEnterHistory = caretAtStart && input.length === 0 && pendingAttachments.length === 0 && pickedImageUrls.length === 0 && pickedFileAttachments.length === 0;

      if (e.key === 'ArrowUp' && (cursor != null || allowEnterHistory)) {
        if (historyItems.length > 0) {
          e.preventDefault();
          if (cursor == null) {
            historyDraftRef.current = { input, pickedImageUrls, pickedFileAttachments };
            historyCursorRef.current = 0;
            const it = historyItems[0];
            const nextInput = (it.content === '[image]' || it.content === '[file]') && ((it.imageUrls?.length ?? 0) + (it.fileAttachments?.length ?? 0) > 0) ? '' : it.content;
            setInput(nextInput);
            setPickedImageUrls(it.imageUrls || []);
            setPickedFileAttachments(it.fileAttachments || []);
            clearAttachments();
            requestAnimationFrame(() => {
              textareaRef.current?.focus();
              if (textareaRef.current) {
                const pos = textareaRef.current.value.length;
                textareaRef.current.selectionStart = textareaRef.current.selectionEnd = pos;
              }
            });
          } else {
            const nextIdx = Math.min(historyItems.length - 1, cursor + 1);
            historyCursorRef.current = nextIdx;
            const it = historyItems[nextIdx];
            const nextInput = (it.content === '[image]' || it.content === '[file]') && ((it.imageUrls?.length ?? 0) + (it.fileAttachments?.length ?? 0) > 0) ? '' : it.content;
            setInput(nextInput);
            setPickedImageUrls(it.imageUrls || []);
            setPickedFileAttachments(it.fileAttachments || []);
            clearAttachments();
            requestAnimationFrame(() => {
              textareaRef.current?.focus();
              if (textareaRef.current) {
                const pos = textareaRef.current.value.length;
                textareaRef.current.selectionStart = textareaRef.current.selectionEnd = pos;
              }
            });
          }
        }
      }

      if (e.key === 'ArrowDown' && cursor != null) {
        e.preventDefault();
        const nextIdx = cursor - 1;
        if (nextIdx < 0) {
          historyCursorRef.current = null;
          const draft = historyDraftRef.current;
          historyDraftRef.current = null;
          if (draft) {
            setInput(draft.input);
            setPickedImageUrls(draft.pickedImageUrls);
            setPickedFileAttachments(draft.pickedFileAttachments);
          } else {
            setInput('');
            setPickedImageUrls([]);
            setPickedFileAttachments([]);
          }
        } else {
          historyCursorRef.current = nextIdx;
          const it = historyItems[nextIdx];
          const nextInput = (it.content === '[image]' || it.content === '[file]') && ((it.imageUrls?.length ?? 0) + (it.fileAttachments?.length ?? 0) > 0) ? '' : it.content;
          setInput(nextInput);
          setPickedImageUrls(it.imageUrls || []);
          setPickedFileAttachments(it.fileAttachments || []);
          clearAttachments();
          requestAnimationFrame(() => {
            textareaRef.current?.focus();
            if (textareaRef.current) {
              const pos = textareaRef.current.value.length;
              textareaRef.current.selectionStart = textareaRef.current.selectionEnd = pos;
            }
          });
        }
        return;
      }
    }

    if (e.key === 'Enter') {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        const { selectionStart, selectionEnd } = e.currentTarget;
        fileMention.replace(selectionStart, selectionEnd, '\n');
      } else if (!e.shiftKey) {
        e.preventDefault();
        handleSubmit();
      }
    }
  };

  const showJobsLoading = connected && jobs.length === 0 && isLoadingJobs;
  return (
    <div className="home-page" data-testid="home-page">
      <HomeNavigation
        workspaceId={workspaceId}
        workspaceTitle={workspaceTitle}
        workdir={workdir}
        refreshKey={refreshKey}
        jobListCache={jobListCache}
        onOpenSettings={onOpenSettings}
        onOpenStats={onOpenStats}
        onOpenJobList={canReadJobs ? () => setJobListOpen(true) : undefined}
        onOpenGraph={onOpenGraph}
        onOpenTimers={onOpenTimers}
        onOpenPushMessages={onOpenPushMessages}
      />

      {jobListOpen && (
        <PanelDialog
          title={t('home.jobHistory')}
          onClose={() => setJobListOpen(false)}
          className="home-job-list-dialog"
          testId="home-job-history"
        >
          <div className="home-job-list" data-testid="home-job-history">
            <div className="home-job-list-header">
              <span className="home-job-list-count">{t('home.jobCount', { count: jobs.length })}</span>
              {(allWorkspaces.length > 0 || filterWorkspaceId) && (
                <label className="home-job-list-filter">
                  <span>{isMobile ? t('home.filterByWorkspaceShort') : t('home.filterByWorkspace')}</span>
                  <select value={filterWorkspaceId} onChange={(event) => setFilterWorkspaceId(event.target.value)}>
                    <option value="">{t('home.allWorkspaces')}</option>
                    {filterWorkspaceId && !wsNameById.has(filterWorkspaceId) && (
                      <option value={filterWorkspaceId}>{filterWorkspaceId}</option>
                    )}
                    {allWorkspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>{ws.title || ws.id}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <div className="home-job-history-body" ref={jobListScrollRef} data-testid="home-job-history-body">
              {showJobsLoading ? (
                <div className="home-job-history-empty" role="status">{t('home.loading')}</div>
              ) : jobsByDay.length === 0 && (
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
      )}

      <div className="home-input-container">
      {connected && acpConfigError && (
        <div className="acp-config-error" data-testid="acp-config-error" role="alert">
          <span>{acpConfigError}</span>
          <button type="button" onClick={() => setAcpConfigError(null)} aria-label="dismiss">×</button>
        </div>
      )}
      <div
        className={`chat-input-wrapper${isDraggingAttachment ? ' attachment-drag-active' : ''}`}
        {...attachmentDropHandlers}
      >
          {isDraggingAttachment && (
            <div className="attachment-drop-overlay" data-testid="attachment-drop-overlay">
              {t('chat.dropAttachment')}
            </div>
          )}
          {fileMention.open && (
            <FileMention
              listId={fileMention.listId}
              keyword={fileMention.open.keyword}
              workdir={fileMention.open.workdir}
              onSelect={fileMention.select}
              onClose={fileMention.close}
              activeIndex={fileMention.activeIndex}
              onActiveIndexChange={fileMention.setActiveIndex}
            />
          )}
          <PendingAttachmentPreviews attachments={pendingAttachments} onRemove={removeAttachment} />
          {pickedImageUrls.length > 0 && (
            <div className="chat-image-preview-row">
              {pickedImageUrls.map((url) => (
                <div key={url} className="chat-image-preview-item">
                  <img src={toImagePreviewUrl(url)} alt="" className="chat-image-preview-thumb" />
                  <button className="chat-image-preview-remove" onClick={() => handleRemovePickedImage(url)}>×</button>
                </div>
              ))}
            </div>
          )}
          <UploadedFilePreviews attachments={pickedFileAttachments} onRemove={handleRemovePickedFile} />
          <SlashFloater items={slashItems} activeIdx={slashActiveIdx} onPick={applySlashItem} onActiveIdxChange={setSlashActiveIdx} />
          <div className={`chat-input-editor${imeComposing ? ' composing' : ''}`}>
            <ComposerBackdrop
              input={fileMention.text}
              fileMentions={fileMention.mentions}
              skillNameSet={skillNameSet}
              backdropRef={backdropRef}
            />
            <textarea
              ref={textareaRef}
              className="chat-input"
              value={fileMention.text}
              onChange={handleInputChange}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              {...fileMention.textareaProps}
              {...compositionHandlers}
              onScroll={(e) => {
                if (backdropRef.current) {
                  backdropRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
              onBlur={() => {
                // On iOS Chrome, force scroll reset after keyboard dismiss
                // to prevent residual viewport offset
                const resetScroll = () => {
                  window.scrollTo(0, 0);
                  document.body.scrollTop = 0;
                  document.documentElement.scrollTop = 0;
                };
                resetScroll();
                setTimeout(resetScroll, 50);
                setTimeout(resetScroll, 150);
              }}
              placeholder="Ask anything (Press Shift + Enter for a new line)"
              disabled={composerLocked}
              rows={1}
            />
          </div>
          {canWriteFiles && <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => { handleImageSelect(e.target.files); e.target.value = ''; }}
          />}
          <div className="chat-input-footer">
            <div className="chat-input-options">
              {!aiProvidersLoaded ? (
                <div className="chat-model-selector">
                  <div className="model-tag disabled home-ai-provider-loading" aria-live="polite">
                    <span>{t('home.loadingAIProviders')}</span>
                  </div>
                </div>
              ) : aiProviders.length === 0 ? (
                <div className="chat-model-selector">
                  <button
                    type="button"
                    className="model-tag home-ai-provider-empty-trigger"
                    onClick={onOpenAIProviderSettings}
                    title={t('home.aiProviderSetupHint')}
                    aria-label={t('home.aiProviderSetupHint')}
                    data-testid="install-ai-provider-entry"
                  >
                    <svg className="home-ai-provider-empty-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 8v8M8 12h8" />
                    </svg>
                    <span>{t('home.aiProviderSetupNeeded')}</span>
                    <span className="home-ai-provider-empty-action">
                      {t('home.aiProviderSetupAction')}
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </span>
                  </button>
                </div>
              ) : (
                <AIProviderPicker
                  label={t('sidebar.selectAIProvider')}
                  value={selectedAIProvider?.ai_provider_id || selectedAIProvider?.type || ''}
                  aiProviders={aiProviders}
                  onChange={handleSelectAIProvider}
                />
              )}
              {selectedAIProvider?.models?.availableModels?.length ? (
                <ModelPicker
                  label={t('chat.selectModel')}
                  value={selectedAIProvider.models.currentModelId}
                  models={selectedAIProvider.models.availableModels}
                  favoriteIds={prefsForAIProvider(aiProviderPrefs, selectedAIProvider)?.favorite_model_ids}
                  onChange={handleSelectModel}
                />
              ) : null}
              {selectedAIProvider?.modes && (selectedAIProvider.modes.availableModes?.length ?? 0) > 1 && (
                <div className="chat-model-selector" ref={modeDropdownRef}>
                  <div
                    className="model-tag"
                    onClick={() => setShowModeDropdown(!showModeDropdown)}
                  >
                    <ConfigurationIcon kind="mode" />
                    <span>{selectedAIProvider.modes.availableModes.find(m => m.id === selectedAIProvider.modes!.currentModeId)?.name || selectedAIProvider.modes.currentModeId}</span>
                    <span className="dropdown-chevron" data-open={showModeDropdown} aria-hidden="true" />
                  </div>
                  {showModeDropdown && (
                    isMobile ? createPortal(
                      <div className="mobile-dropdown-overlay" onClick={() => setShowModeDropdown(false)}>
                        <div className="mobile-dropdown-sheet" onClick={e => e.stopPropagation()}>
                          {selectedAIProvider.modes.availableModes.map((m) => (
                            <div
                              key={m.id}
                              className={`model-dropdown-item ${m.id === selectedAIProvider.modes!.currentModeId ? 'active' : ''}`}
                              onClick={() => {
                                handleSelectMode(m.id);
                                setShowModeDropdown(false);
                              }}
                            >
                              <div className="model-dropdown-info">
                                <span className="model-dropdown-name">{m.name}</span>
                                {m.description && <span className="model-dropdown-provider">{m.description}</span>}
                              </div>
                              {m.id === selectedAIProvider.modes!.currentModeId && (
                                <svg className="model-dropdown-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                  <path d="M20 6L9 17l-5-5" />
                                </svg>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>,
                      document.body
                    ) : (
                    <div className="model-dropdown">
                      {selectedAIProvider.modes.availableModes.map((m) => (
                        <div
                          key={m.id}
                          className={`model-dropdown-item ${m.id === selectedAIProvider.modes!.currentModeId ? 'active' : ''}`}
                          onClick={() => {
                            handleSelectMode(m.id);
                            setShowModeDropdown(false);
                          }}
                        >
                          <div className="model-dropdown-info">
                            <span className="model-dropdown-name">{m.name}</span>
                            {m.description && <span className="model-dropdown-provider">{m.description}</span>}
                          </div>
                          {m.id === selectedAIProvider.modes!.currentModeId && (
                            <svg className="model-dropdown-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M20 6L9 17l-5-5" />
                            </svg>
                          )}
                        </div>
                      ))}
                    </div>
                    )
                  )}
                </div>
              )}
              {selectedAIProvider?.thoughtLevels && (selectedAIProvider.thoughtLevels.availableThoughtLevels?.length ?? 0) > 1 && (
                <div className="chat-model-selector" ref={thoughtLevelDropdownRef}>
                  <div
                    className="model-tag"
                    onClick={() => setShowThoughtLevelDropdown(!showThoughtLevelDropdown)}
                  >
                    <ConfigurationIcon kind="thought" />
                    <span>{selectedAIProvider.thoughtLevels.availableThoughtLevels.find(m => m.id === selectedAIProvider.thoughtLevels!.currentThoughtLevelId)?.name || selectedAIProvider.thoughtLevels.currentThoughtLevelId}</span>
                    <span className="dropdown-chevron" data-open={showThoughtLevelDropdown} aria-hidden="true" />
                  </div>
                  {showThoughtLevelDropdown && (
                    isMobile ? createPortal(
                      <div className="mobile-dropdown-overlay" onClick={() => setShowThoughtLevelDropdown(false)}>
                        <div className="mobile-dropdown-sheet" onClick={e => e.stopPropagation()}>
                          {selectedAIProvider.thoughtLevels.availableThoughtLevels.map((m) => (
                            <div
                              key={m.id}
                              className={`model-dropdown-item ${m.id === selectedAIProvider.thoughtLevels!.currentThoughtLevelId ? 'active' : ''}`}
                              onClick={() => {
                                handleSelectThoughtLevel(m.id);
                                setShowThoughtLevelDropdown(false);
                              }}
                            >
                              <div className="model-dropdown-info">
                                <span className="model-dropdown-name">{m.name}</span>
                                {m.description && <span className="model-dropdown-provider">{m.description}</span>}
                              </div>
                              {m.id === selectedAIProvider.thoughtLevels!.currentThoughtLevelId && (
                                <svg className="model-dropdown-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                  <path d="M20 6L9 17l-5-5" />
                                </svg>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>,
                      document.body
                    ) : (
                    <div className="model-dropdown">
                      {selectedAIProvider.thoughtLevels.availableThoughtLevels.map((m) => (
                        <div
                          key={m.id}
                          className={`model-dropdown-item ${m.id === selectedAIProvider.thoughtLevels!.currentThoughtLevelId ? 'active' : ''}`}
                          onClick={() => {
                            handleSelectThoughtLevel(m.id);
                            setShowThoughtLevelDropdown(false);
                          }}
                        >
                          <div className="model-dropdown-info">
                            <span className="model-dropdown-name">{m.name}</span>
                            {m.description && <span className="model-dropdown-provider">{m.description}</span>}
                          </div>
                          {m.id === selectedAIProvider.thoughtLevels!.currentThoughtLevelId && (
                            <svg className="model-dropdown-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M20 6L9 17l-5-5" />
                            </svg>
                          )}
                        </div>
                      ))}
                    </div>
                    )
                  )}
                </div>
              )}
              <DurationBadge variant="total" showIcon showZero />
              <TokenUsageBadge totalTokens={0} estimated />
              {selectedAIProvider && (
                <AIProviderUsageCard
                  aiProviderType={selectedAIProvider.type}
                  displayName={selectedAIProvider.display_name}
                />
              )}
              {canReadStats && <SystemStatsRings />}
            </div>
            <div className="chat-input-actions">
              <MessagePresetHistoryMenu
                workspaceId={workspaceId}
                disabled={!jobEnable || isInitializing}
                isMobile={isMobile}
                currentInput={fileMention.text}
                historyItems={historyItems}
                onApplyPreset={(content, mode) => {
                  setComposerDraft((current) => ({
                    ...current,
                    text: mode === 'append' && current.text ? `${current.text}\n\n${content}` : content,
                  }));
                  fileMention.close();
                  closeSlash();
                  historyCursorRef.current = null;
                  historyDraftRef.current = null;
                  requestAnimationFrame(() => {
                    textareaRef.current?.focus();
                    if (textareaRef.current) textareaRef.current.selectionStart = textareaRef.current.selectionEnd = textareaRef.current.value.length;
                  });
                }}
                onApplyHistory={(item) => {
                  const nextInput = (item.content === '[image]' || item.content === '[file]') && ((item.imageUrls?.length ?? 0) + (item.fileAttachments?.length ?? 0) > 0) ? '' : item.content;
                  setComposerDraft({
                    text: nextInput,
                    imageUrls: item.imageUrls || [],
                    fileAttachments: item.fileAttachments || [],
                  });
                  clearAttachments();
                  fileMention.close();
                  closeSlash();
                  historyCursorRef.current = null;
                  historyDraftRef.current = null;
                  requestAnimationFrame(() => {
                    textareaRef.current?.focus();
                    if (textareaRef.current) textareaRef.current.selectionStart = textareaRef.current.selectionEnd = textareaRef.current.value.length;
                  });
                }}
              />
              {canWriteFiles && <button
                className="chat-btn upload-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={isInitializing || !jobEnable || !connected}
                title={t('chat.uploadAttachment')}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="m21.4 11.6-8.9 8.9a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
                </svg>
              </button>}
              <button
                className="chat-btn send-btn"
                onClick={handleSubmit}
                disabled={(!input.trim() && pendingAttachments.length === 0 && pickedImageUrls.length === 0 && pickedFileAttachments.length === 0) || isInitializing || !selectedAIProvider || !jobEnable || !connected || pendingAttachments.some((attachment) => attachment.uploading)}
                aria-label={t('chat.sendMessage')}
                data-testid="home-send-button"
              >
                <SendIcon />
              </button>
            </div>
          </div>
          {selectedAIProvider && (
            <div
              ref={wsSwitchRef}
              className={`workdir-row ${canSwitchWorkspaceInFooter ? 'switchable' : ''}`}
              title={
                canSwitchWorkspaceInFooter
                  ? '切换工作空间'
                  : `${workspaceTitle || workspaceId || ''} : ${workdir}`
              }
              onClick={canSwitchWorkspaceInFooter ? () => setWsSwitchOpen((v) => !v) : undefined}
            >
              {workspaceId && (
                <span
                  className="workdir-ws-strip"
                  style={{ backgroundColor: workspaceColor(workspaceId) }}
                  aria-hidden
                />
              )}
              <span className="workdir-icon">🗂️</span>
              <span className="workdir-label">Workspace({workspaceTitle || workspaceId || '—'}) :</span>
              <span className="workdir-path-branch">
                <code
                  className={`workdir-path${!canSwitchWorkspaceInFooter && jobEnable ? ' clickable' : ''}`}
                  onClick={
                    !canSwitchWorkspaceInFooter && jobEnable
                      ? (e) => { e.stopPropagation(); handleSelectDir(); }
                      : undefined
                  }
                  style={!canSwitchWorkspaceInFooter && jobEnable ? { cursor: 'pointer' } : undefined}
                >
                  {workdir || '—'}
                </code>
                {gitBranch && (
                  <span className="workdir-branch" title={`git: ${gitBranch}`}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <circle cx="6" cy="6" r="2.5" />
                      <circle cx="6" cy="18" r="2.5" />
                      <circle cx="18" cy="7" r="2.5" />
                      <path d="M6 8.5v7" />
                      <path d="M18 9.5c0 3-3 3.5-6 4.5" />
                    </svg>
                    <span className="workdir-branch-name">{gitBranch}</span>
                  </span>
                )}
              </span>
              {canSwitchWorkspaceInFooter && (
                <span className="dropdown-chevron workdir-switch-caret" data-open={wsSwitchOpen} aria-hidden="true" />
              )}
              <button className="workdir-copy" onClick={(e) => { e.stopPropagation(); copyToClipboard(workdir); }} title="Copy path">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
                </svg>
              </button>
              {canSwitchWorkspaceInFooter && wsSwitchOpen && wsSwitchRef.current && createPortal(
                (() => {
                  const rect = wsSwitchRef.current.getBoundingClientRect();
                  return (
                    <div
                      className="workdir-switch-dropdown"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        position: 'fixed',
                        left: rect.left,
                        bottom: window.innerHeight - rect.top + 4,
                        zIndex: 9999,
                      }}
                    >
                      {allWorkspaces.map((ws) => (
                        <div
                          key={ws.id}
                          className={`workdir-switch-item ${ws.id === workspaceId ? 'active' : ''}`}
                          onClick={() => {
                            setWsSwitchOpen(false);
                            if (ws.id !== workspaceId) onSelectWorkspace?.(ws);
                          }}
                          title={ws.workdir}
                        >
                          <span
                            className="workdir-switch-item-color"
                            style={{ backgroundColor: workspaceColor(ws) }}
                          />
                          <span className="workdir-switch-item-title">{ws.title || ws.id}</span>
                          <span className="workdir-switch-item-path">{ws.workdir}</span>
                        </div>
                      ))}
                    </div>
                  );
                })(),
                document.body
              )}
            </div>
          )}
        </div>
      </div>

      {showDirPicker && (
        <DirPicker
          initialPath={workdir}
          basePath={workspaceWorkdir}
          onConfirm={handleDirConfirm}
          onCancel={() => setShowDirPicker(false)}
        />
      )}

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

    </div>
  );
}
