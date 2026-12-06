import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useJobChat, type JobSnapshotIdentity } from '../hooks/useJobChat';
import { MessageList, type MessageListHandle, type TimelineViewState } from './MessageList';
import { phaseLabel } from '../utils/chatPhase';
import { ChatInput } from './ChatInput';
import { GraphSessionSidebar } from './GraphSessionSidebar';
import { StepOutline } from './StepOutline';
import { FileBrowser } from './FileBrowser';
import { WorkspaceInstructionsEditor } from './WorkspaceInstructionsEditor';
import { AIProviderIdentityIcon } from './AIProviderIdentityIcon';
import { BackButton } from './BackButton';
import { TerminalDialog } from './TerminalDialog';
import { TerminalIcon } from './TerminalIcon';
import { MessageRoleEnum, MessageStatusEnum, type AIProviderInfo, type UserMessage, type FileAttachment, type WorkspaceInfo } from '../types';
import { ServerClockProvider } from '../contexts/ServerClock';
import { registerWorkspaceColors } from '../utils/workspace';
import { ensureAIProviderDisplays, invalidateAIProviderDisplays, peekAIProviderDisplay, useAIProviderDisplayVersion } from '../utils/aiProviderDisplay';
import { fetchAIProviderPrefs, prefsForAIProvider, type AIProviderPrefsMap } from '../utils/aiProviderPrefs';
import { relinkACPThoughtLevels, setACPConfig, type ACPConfigState, type ACPConfigTarget } from '../utils/acpConfig';
import { useAuthPrincipal } from '../auth';
import { fetchAIProviderList } from '../api/aiProviders';
import './JobChat.css';

const GraphRunProgress = lazy(() =>
  import('./GraphRunProgress').then((module) => ({ default: module.GraphRunProgress })),
);

// Must match the backend limit in backend/cmd/web/handler/job.go (jobTitleMaxLen).
const JOB_TITLE_MAX_LEN = 200;

async function loadAIProviderList(): Promise<{ aiProviders: AIProviderInfo[]; workdir: string; jobEnable: boolean; error?: string }> {
  try {
    return await fetchAIProviderList();
  } catch (err) {
    console.error('Failed to fetch AI Provider list:', err);
    return {
      aiProviders: [],
      workdir: '',
      jobEnable: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function matchesAIProviderReference(aiProvider: AIProviderInfo, reference: string): boolean {
  const resolvedId = peekAIProviderDisplay(reference)?.aiProviderId;
  return aiProvider.type === reference || aiProvider.ai_provider_id === reference
    || (!!resolvedId && aiProvider.ai_provider_id === resolvedId);
}

function matchesAIProviderModel(aiProvider: AIProviderInfo, modelId: string): boolean {
  return aiProvider.model_id === modelId || !!aiProvider.models?.availableModels.some((model) => model.modelId === modelId);
}

interface JobChatProps {
  existingJobId: string;
  initialMessage?: string | null;
  initialMessageClientId?: string;
  initialImageUrls?: string[];
  initialFileAttachments?: FileAttachment[];
  initialWorkdir?: string;
  initialSessionId?: string;
  initialModelId?: string;
  initialAIProviderType?: string;
  initialAcpMode?: string;
  initialAcpThoughtLevel?: string;
  workspaceId?: string;
  shareToken?: string;
  isReadonly?: boolean;
  onBack?: () => void;
  onJobLoaded?: (jobId: string, job: JobSnapshotIdentity) => boolean | void;
  onInitialMessageAccepted?: (clientMessageId: string) => void;
  onOpenSettings?: () => void;
  onOpenStats?: () => void;
  /** Open the Graph Workflows page. Mirrors the home page's button so both
   *  toolbars expose the same shared actions. */
  onOpenGraph?: () => void;
  onStartNewChat?: (modelId: string, aiProviderType: string, workdir?: string) => void;
  /** Open another workspace's home from the footer workspace picker. */
  onSwitchWorkspaceChat?: (ws: WorkspaceInfo) => void;
  /** Fired when the existing Job 404s on /job/:id (deleted or never
   *  existed). Lets the parent clear the stale jobId from URL + state and
   *  route the user back to the workspace home. */
  onJobNotFound?: (jobId: string, detail: string) => void;
}

export function JobChat(props: JobChatProps) {
  const { existingJobId, initialMessage, initialMessageClientId, initialImageUrls, initialFileAttachments, initialWorkdir, initialSessionId, initialModelId, initialAIProviderType, initialAcpMode, initialAcpThoughtLevel, workspaceId, shareToken, isReadonly, onBack, onJobLoaded, onInitialMessageAccepted, onOpenSettings, onOpenStats, onOpenGraph, onStartNewChat, onSwitchWorkspaceChat, onJobNotFound } = props;
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const canExecuteJobs = !isReadonly && (principal?.permissions.includes('job.execute') ?? false);
  const canManageJobs = !isReadonly && (principal?.permissions.includes('job.manage') ?? false);
  const canShareJobs = !isReadonly && (principal?.permissions.includes('job.share') ?? false);
  const canReadAIProviders = !isReadonly && (principal?.permissions.includes('ai-provider.read') ?? false);
  const canReadConfig = !isReadonly && (principal?.permissions.includes('config.read') ?? false);
  const canReadFiles = !isReadonly && (principal?.permissions.includes('file.read') ?? false);
  const canWriteFiles = !isReadonly && (principal?.permissions.includes('file.write') ?? false);
  const canReadWorkspaces = !isReadonly && (principal?.permissions.includes('workspace.read') ?? false);
  const canReadStats = !isReadonly && (principal?.permissions.includes('stats.read') ?? false);
  const canOpenTerminal = !isReadonly && !!existingJobId && (principal?.permissions.includes('terminal.open') ?? false);
  const [terminalOpen, setTerminalOpen] = useState(false);

  // Read the workspace title from the cross-page cache populated by App.tsx
  // on first boot. Falls back to the id when missing. Keeps the chat-page
  // workdir row responsive to workspace switches without a round-trip.
  // State (not useMemo) so the settings-panel "quartet:workspace-updated"
  // event can force a refresh when the user renames / changes workdir —
  // otherwise a rename in Settings wouldn't show up until full reload.
  const readWsMeta = useCallback((id: string | undefined): { title?: string; workdir?: string } => {
    if (!id) return {};
    try {
      const raw = localStorage.getItem(`workspace_${id}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          title: typeof parsed?.title === 'string' ? parsed.title : undefined,
          workdir: typeof parsed?.workdir === 'string' ? parsed.workdir : undefined,
        };
      }
    } catch { /* ignore */ }
    return {};
  }, []);
  const [workspaceMeta, setWorkspaceMeta] = useState<{ title?: string; workdir?: string }>(() => readWsMeta(workspaceId));
  useEffect(() => {
    setWorkspaceMeta(readWsMeta(workspaceId));
  }, [workspaceId, readWsMeta]);
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const ws = (e as CustomEvent).detail as { id?: string; title?: string; workdir?: string } | null;
      if (!ws?.id || ws.id !== workspaceId) return;
      setWorkspaceMeta({ title: ws.title, workdir: ws.workdir });
    };
    window.addEventListener('quartet:workspace-updated', onUpdated);
    return () => window.removeEventListener('quartet:workspace-updated', onUpdated);
  }, [workspaceId]);
  const workspaceTitle = workspaceMeta.title;

  // The home page already has the complete user message before this page
  // mounts. Seed it into chat state immediately instead of making the bubble
  // wait for job hydration, AI Provider refresh and SSE readiness.
  const [initialUserMessage] = useState<UserMessage | undefined>(() => {
    if (!initialMessage) return undefined;
    const id = initialMessageClientId
      ?? crypto.randomUUID?.()
      ?? `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    return {
      id,
      role: MessageRoleEnum.USER,
      content: initialMessage,
      createdAt: Date.now(),
      status: MessageStatusEnum.Finished,
      clientMessageId: id,
      pending: true,
      failed: false,
      deliveryStatus: 'sending',
      imageUrls: initialImageUrls?.length ? initialImageUrls : undefined,
      fileAttachments: initialFileAttachments?.length ? initialFileAttachments : undefined,
    };
  });

  const {
    jobId,
    jobTitle,
    setJobTitle,
    jobShareToken: initialShareToken,
    jobShareShowWorkspaceName: initialShareShowWorkspaceName,
    publicWorkspaceName,
    messages,
    isLoading,
    isLoadingHistory,
    hasMoreEarlierMessages,
    activePhase,
    error,
    titleGenerationError,
    clearTitleGenerationError,
    sessionModelId: latestSessionModelId,
    sessionType,
    jobInitialAIProviderId,
    sessionACPMode: latestSessionACPMode,
    sessionACPThoughtLevel: latestSessionACPThoughtLevel,
    totalTokens,
    tokenUsageEstimated,
    roundStartedAt,
    roundFinishedAt,
    lastJobFinishedAt,
    interactiveAccumulatedMs,
    sessionWorkdir,
    isGraph,
    graphRunId,
    graphRunStatusSnapshot,
    graphStreamError,
    applyGraphRunStatusSnapshot,
    graphSessionStatus,
    graphSessions,
    activeSessionId,
    setActiveSessionId,
    graphSessionLoadError,
    retryGraphSessionLoad,
    endedSessionIds,
    loadedSessionIds,
    sendMessage,
    queueMessage,
    cancelQueuedMessage,
    queuedMessages,
    messageQueuePaused,
    messageQueuePauseReason,
    continueMessageQueue,
    stopGeneration,
    clearMessages,
    loadEarlierMessages,
    eventsReady,
    getSessionMeta,
    getServerNow,
  } = useJobChat({ existingJobId, initialSessionId, shareToken, initialUserMessage, onJobLoaded, onJobNotFound });

  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [aiProviderListLoaded, setAIProviderListLoaded] = useState(false);
  const [aiProviderPrefs, setAIProviderPrefs] = useState<AIProviderPrefsMap>({});
  const [workdir, setWorkdir] = useState(initialWorkdir || '');
  const [hasUserSelected, setHasUserSelected] = useState(false);
  // Per-dimension manual-control flags. Once the user picks a mode /
  // thought_level, the session-reported value (sessionACPMode /
  // sessionACPThoughtLevel) must stop pinning that selector — mirrors
  // hasUserSelected for model. Tracked separately so switching mode does not
  // freeze the model selector's session-follow (and vice versa). Reset on job
  // switch via the component's key={jobId} remount.
  const [hasUserSelectedMode, setHasUserSelectedMode] = useState(false);
  const [hasUserSelectedThoughtLevel, setHasUserSelectedThoughtLevel] = useState(false);
  const [acpConfigError, setAcpConfigError] = useState<string | null>(null);
  const [initialAIProviderRefreshPending, setInitialAIProviderRefreshPending] = useState(false);
  const [jobEnable, setJobEnable] = useState(false);

  useAIProviderDisplayVersion();
  const availableAIProviders = useMemo(() => aiProviders.filter((a) => a.available !== false), [aiProviders]);
  const activeGraphSessionMeta = isGraph && activeSessionId ? getSessionMeta(activeSessionId) : null;
  const sessionModelId = isGraph ? activeGraphSessionMeta?.modelId ?? null : latestSessionModelId;
  const sessionACPMode = isGraph ? activeGraphSessionMeta?.acpMode ?? null : latestSessionACPMode;
  const sessionACPThoughtLevel = isGraph ? activeGraphSessionMeta?.acpThoughtLevel ?? null : latestSessionACPThoughtLevel;
  // A recorded provider takes precedence because model IDs may be shared across providers.
  const activeAIProviderReference = isGraph
    ? activeGraphSessionMeta?.type
    : sessionType || jobInitialAIProviderId || initialAIProviderType;
  const selectedAIProviderIndex = (() => {
    if (activeAIProviderReference) {
      return aiProviders.findIndex((a) => matchesAIProviderReference(a, activeAIProviderReference));
    }
    const legacyModelId = sessionModelId || initialModelId;
    const legacyAIProvider = (legacyModelId && availableAIProviders.find((a) => matchesAIProviderModel(a, legacyModelId)))
      || (isGraph ? undefined : availableAIProviders[0]);
    return legacyAIProvider ? aiProviders.indexOf(legacyAIProvider) : -1;
  })();
  const selectedAIProvider = aiProviders[selectedAIProviderIndex] ?? null;
  const aiProviderSendDisabled = !selectedAIProvider || selectedAIProvider.available === false;
  const usageAIProviderType = canReadAIProviders && !aiProviderSendDisabled ? selectedAIProvider?.type : undefined;

  const [graphSessionSidebarOpen, setGraphSessionSidebarOpen] = useState(false);
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  const [instructionsEditorOpen, setInstructionsEditorOpen] = useState(false);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  // Step outline panel (right side): lists thinking / tool-call / assistant
  // steps with per-step duration; clicking a row scrolls the bubble into view.
  const [outlineOpen, setOutlineOpen] = useState(false);
  // Workspaces list for the Workspace-tag dropdown in the footer. Fetched once
  // when the chat page mounts (outside readonly share mode). Kept in state so
  // newly-created workspaces show up after a Settings-dialog refresh.
  const [allWorkspaces, setAllWorkspaces] = useState<WorkspaceInfo[]>([]);
  useEffect(() => {
    if (!canReadWorkspaces) return;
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
  }, [canReadWorkspaces]);
  // Patch the workspaces list on the fly when Settings edits / deletes a
  // workspace. Avoids stale titles in the footer dropdown.
  useEffect(() => {
    if (isReadonly) return;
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
    window.addEventListener('quartet:workspace-updated', onUpdated);
    window.addEventListener('quartet:workspace-deleted', onDeleted);
    return () => {
      window.removeEventListener('quartet:workspace-updated', onUpdated);
      window.removeEventListener('quartet:workspace-deleted', onDeleted);
    };
  }, [isReadonly]);
  const [userAvatarUrl, setUserAvatarUrl] = useState('');
  const [jobShareToken, setJobShareToken] = useState<string | null>(null);
  const [shareCopied, setShareCopied] = useState(false);
  const [shareSettingsOpen, setShareSettingsOpen] = useState(false);
  const [shareShowWorkspaceName, setShareShowWorkspaceName] = useState(false);
  const [shareSettingsSaving, setShareSettingsSaving] = useState(false);
  const [shareSettingsError, setShareSettingsError] = useState<string | null>(null);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editingTitleValue, setEditingTitleValue] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleEditError, setTitleEditError] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const initialMessageSent = useRef(false);
  const [initialDispatchPending, setInitialDispatchPending] = useState(!!initialMessage);
  // Failure exit for the home-page first-message handoff: when the AI Provider list
  // can never yield a selected AI Provider (fetch failed / no AI Providers configured) the
  // dispatch effect below can never run, so surface the cause and release the
  // composer instead of leaving it disabled forever. Stored as an i18n key +
  // params so the banner re-translates on language switch.
  const [aiProviderListError, setAIProviderListError] = useState<{ key: string; params?: Record<string, string> } | null>(null);
  const refreshedAIProviderModelsRef = useRef<Set<string>>(new Set());
  const headerMoreRef = useRef<HTMLDivElement | null>(null);

  // Sync share token from loaded job data
  useEffect(() => {
    if (initialShareToken) setJobShareToken(initialShareToken);
  }, [initialShareToken]);
  useEffect(() => {
    setShareShowWorkspaceName(initialShareShowWorkspaceName);
  }, [initialShareShowWorkspaceName]);

  // Update document title based on job title or first user message
  useEffect(() => {
    if (jobTitle) {
      const short = jobTitle.length > 50 ? jobTitle.slice(0, 50) + '...' : jobTitle;
      document.title = `${short} - Quartet`;
    } else {
      const firstUserMsg = messages.find((m) => m.role === 'user');
      if (firstUserMsg?.content) {
        const text = firstUserMsg.content.trim();
        const short = text.length > 50 ? text.slice(0, 50) + '...' : text;
        document.title = `${short} - Quartet`;
      } else {
        document.title = 'Chat - Quartet';
      }
    }
  }, [messages, jobTitle]);

  useEffect(() => {
    if (!canReadConfig) return;
    fetch('/api/v1/config/settings/get')
      .then((res) => res.json())
      .then((data) => {
        if (data?.code === 0 && data.settings?.avatar_url) {
          setUserAvatarUrl(data.settings.avatar_url);
        }
      })
      .catch(() => {});
  }, [canReadConfig]);

  // Per-ai-provider favorites for the model dropdown grouping. Skip in readonly/
  // shared views (no settings access). Defaults are not applied here — they
  // were resolved on ChatPage before this Job existed.
  useEffect(() => {
    if (!canReadConfig) return;
    fetchAIProviderPrefs().then(setAIProviderPrefs).catch(() => {});
  }, [canReadConfig]);

  useEffect(() => {
    if (!canReadAIProviders) {
      setAIProviders([]);
      setAIProviderListLoaded(false);
      setJobEnable(false);
      setInitialAIProviderRefreshPending(false);
      return;
    }
    let cancelled = false;
    void loadAIProviderList().then(({ aiProviders: list, jobEnable: je, error: listError }) => {
      if (cancelled) return;
      setAIProviderListLoaded(true);
      setInitialAIProviderRefreshPending(false);
      if (initialMessage && !list.some((a) => a.available !== false) && !initialMessageSent.current) {
        setInitialDispatchPending(false);
        setAIProviderListError(
          listError
            ? { key: 'chat.loadAIProvidersFailed', params: { error: listError } }
            : { key: 'chat.noAIProvidersAvailable' }
        );
      } else if (listError) {
        setAIProviderListError({ key: 'chat.loadAIProviderStatusFailed', params: { error: listError } });
      }
      // Apply initial modelId/acpMode to the matching AI Provider so the initial
      // message uses the model the user selected on the ChatPage.
      let finalList = list;
      if (initialModelId || initialAcpMode || initialAcpThoughtLevel) {
        finalList = list.map((aiProvider) => {
          // Identify the target AI Provider by type when a specific ACP AI Provider is
          // known (model id can collide across ACP AI Providers); otherwise fall back
          // to model id.
          const isTarget = initialAIProviderType
            ? matchesAIProviderReference(aiProvider, initialAIProviderType)
            : !!initialModelId && matchesAIProviderModel(aiProvider, initialModelId);
          if (!isTarget) return aiProvider;
          let updated = aiProvider;
          if (initialModelId && updated.models && updated.models.availableModels.some((m) => m.modelId === initialModelId) && updated.models.currentModelId !== initialModelId) {
            updated = { ...updated, models: { ...updated.models, currentModelId: initialModelId } };
          }
          if (initialAcpMode && updated.modes && updated.modes.currentModeId !== initialAcpMode) {
            updated = { ...updated, modes: { ...updated.modes, currentModeId: initialAcpMode } };
          }
          if (initialAcpThoughtLevel && updated.thoughtLevels && updated.thoughtLevels.currentThoughtLevelId !== initialAcpThoughtLevel) {
            updated = { ...updated, thoughtLevels: { ...updated.thoughtLevels, currentThoughtLevelId: initialAcpThoughtLevel } };
          }
          return updated;
        });
      }

      setAIProviders(finalList);
      setJobEnable(je);
      if (!initialMessage || initialMessageSent.current) return;

      const selected = initialAIProviderType
        ? finalList.find((a) => matchesAIProviderReference(a, initialAIProviderType))
        : finalList.find((a) => a.available !== false && !!initialModelId && matchesAIProviderModel(a, initialModelId))
          ?? finalList.find((a) => a.available !== false);
      const selectedModelId = selected?.models?.currentModelId;
      if (!selected || selected.available === false || !selectedModelId) return;

      const refreshKey = `${selected.type}::${selectedModelId}`;
      refreshedAIProviderModelsRef.current.add(refreshKey);
      setInitialAIProviderRefreshPending(true);
      void relinkACPThoughtLevels(selected.type, selectedModelId).then((state) => {
        if (cancelled) return;
        let thoughtLevels = state;
        if (initialAcpThoughtLevel && thoughtLevels.availableThoughtLevels.some((level) => level.id === initialAcpThoughtLevel)) {
          thoughtLevels = { ...thoughtLevels, currentThoughtLevelId: initialAcpThoughtLevel };
        }
        setAIProviders((prev) => prev.map((aiProvider) =>
          aiProvider.type === selected.type && aiProvider.models?.currentModelId === selectedModelId
            ? { ...aiProvider, thoughtLevels }
            : aiProvider
        ));
      }).catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        setAcpConfigError(msg);
        console.error('[JobChat] refresh initial ACP thought levels failed:', err);
      }).finally(() => {
        if (!cancelled) setInitialAIProviderRefreshPending(false);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [canReadAIProviders, existingJobId, initialMessage, initialAIProviderType, initialModelId, initialAcpMode, initialAcpThoughtLevel]);

  useEffect(() => {
    if (sessionWorkdir) setWorkdir(sessionWorkdir);
  }, [sessionWorkdir]);

  useEffect(() => {
    if (!sessionModelId && !sessionACPMode && !sessionACPThoughtLevel) return;
    if (aiProviderSendDisabled) return;

    setAIProviders((prev) => prev.map((aiProvider, idx) => {
      if (idx !== selectedAIProviderIndex) return aiProvider;

      let updated = aiProvider;
      if (!hasUserSelected && sessionModelId && updated.models && updated.models.availableModels.some((m) => m.modelId === sessionModelId) && updated.models.currentModelId !== sessionModelId) {
        updated = { ...updated, models: { ...updated.models, currentModelId: sessionModelId } };
      }
      if (!hasUserSelectedMode && sessionACPMode && updated.modes && updated.modes.currentModeId !== sessionACPMode) {
        updated = { ...updated, modes: { ...updated.modes, currentModeId: sessionACPMode } };
      }
      if (!hasUserSelectedThoughtLevel && sessionACPThoughtLevel && updated.thoughtLevels && updated.thoughtLevels.currentThoughtLevelId !== sessionACPThoughtLevel) {
        updated = { ...updated, thoughtLevels: { ...updated.thoughtLevels, currentThoughtLevelId: sessionACPThoughtLevel } };
      }
      return updated;
    }));
  }, [sessionModelId, sessionACPMode, sessionACPThoughtLevel, activeAIProviderReference, aiProviderSendDisabled, selectedAIProviderIndex, hasUserSelected, hasUserSelectedMode, hasUserSelectedThoughtLevel]);

  useEffect(() => {
    if (!headerMoreOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (!headerMoreRef.current?.contains(event.target as Node)) {
        setHeaderMoreOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setHeaderMoreOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [headerMoreOpen]);

  const headerTitle = (() => {
    if (jobTitle) {
      return jobTitle.length > 40 ? jobTitle.slice(0, 40) + '...' : jobTitle;
    }
    const firstUserMsg = messages.find((m) => m.role === 'user');
    if (firstUserMsg?.content) {
      const text = firstUserMsg.content.trim();
      return text.length > 40 ? text.slice(0, 40) + '...' : text;
    }
    return 'Quartet';
  })();

  // Existing jobs learn their real AI Provider/model from session history after the
  // AI Provider list has already loaded. Refresh that concrete pair once as soon as
  // it becomes selected so ChatInput never combines a restored model with the
  // probe cache's thought-level list from another model.
  useEffect(() => {
    if (!canExecuteJobs || !selectedAIProvider || selectedAIProvider.available === false || (isLoadingHistory && !initialMessage)) return;

    const modelId = !hasUserSelected && sessionModelId
      ? sessionModelId
      : selectedAIProvider.models?.currentModelId;
    if (!modelId || !selectedAIProvider.models?.availableModels.some((model) => model.modelId === modelId)) return;

    const refreshKey = `${selectedAIProvider.type}::${modelId}`;
    if (refreshedAIProviderModelsRef.current.has(refreshKey)) return;
    refreshedAIProviderModelsRef.current.add(refreshKey);

    let cancelled = false;
    setAcpConfigError(null);
    void relinkACPThoughtLevels(selectedAIProvider.type, modelId).then((state) => {
      if (cancelled) return;
      const preferred = hasUserSelectedThoughtLevel
        ? selectedAIProvider.thoughtLevels?.currentThoughtLevelId
        : sessionACPThoughtLevel || initialAcpThoughtLevel;
      const thoughtLevels = preferred && state.availableThoughtLevels.some((level) => level.id === preferred)
        ? { ...state, currentThoughtLevelId: preferred }
        : state;
      setAIProviders((prev) => prev.map((aiProvider) =>
        aiProvider.type === selectedAIProvider.type
          ? {
              ...aiProvider,
              models: aiProvider.models ? { ...aiProvider.models, currentModelId: modelId } : aiProvider.models,
              thoughtLevels,
            }
          : aiProvider
      ));
    }).catch((err) => {
      if (cancelled) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAcpConfigError(msg);
      console.error('[JobChat] refresh restored ACP thought levels failed:', err);
    });
    return () => {
      cancelled = true;
    };
  }, [
    hasUserSelected,
    hasUserSelectedThoughtLevel,
    initialAcpThoughtLevel,
    initialMessage,
    isLoadingHistory,
    canExecuteJobs,
    selectedAIProvider,
    sessionACPThoughtLevel,
    sessionModelId,
  ]);

  // History must keep rendering after an AI Provider is renamed or deleted, so when
  // the current AI Provider list cannot resolve the session's reference (type /
  // legacy serve command) we consult the retained catalog records through the
  // aiProviderDisplay cache: deleted custom AI 提供商 render with a「（已删除）」
  // suffix and unresolvable references render as「未知 AI 提供商」. In share mode
  // the cache is primed by the public responses' AI Providers maps; privately the
  // batch resolve endpoint fills it (see the effect below).
  const resolveAIProviderForSession = useCallback((sessionId?: string): { iconUrl?: string; displayName?: string; deleted?: boolean; unknown?: boolean } => {
    const meta = sessionId ? getSessionMeta(sessionId) : null;
    // The main session's messages carry no sessionId; its reference is the
    // active session type reported by the history response.
    const ref = meta?.type || (!sessionId ? activeAIProviderReference : null);
    if (ref) {
      const matched = aiProviders.find((a) => matchesAIProviderReference(a, ref));
      if (matched) {
        return { iconUrl: matched.icon_url, displayName: matched.display_name };
      }
      const info = peekAIProviderDisplay(ref);
      if (info) {
        return {
          iconUrl: info.iconUrl || undefined,
          displayName: info.deleted ? t('chat.aiProviderDeletedName', { name: info.displayName }) : info.displayName,
          deleted: info.deleted,
        };
      }
      if (info === null) {
        return { displayName: t('chat.unknownAIProvider'), unknown: true };
      }
      return { displayName: ref };
    }
    // No type recorded (very old sessions): keep the historical model-id
    // matching, then the selectedAIProvider fallback.
    const modelId = meta?.modelId;
    if (modelId) {
      const matched = aiProviders.find((a) => matchesAIProviderModel(a, modelId));
      if (matched) {
        return { iconUrl: matched.icon_url, displayName: matched.display_name };
      }
    }
    return { iconUrl: selectedAIProvider?.icon_url, displayName: selectedAIProvider?.display_name };
  }, [aiProviders, selectedAIProvider, getSessionMeta, activeAIProviderReference, t]);
  const publicAIProviderIdentity = isReadonly ? resolveAIProviderForSession(activeSessionId || undefined) : null;

  useEffect(() => {
    if (shareToken) return;
    const refresh = (event: Event) => {
      const aiProviderID = (event as CustomEvent<{ aiProviderId?: string }>).detail?.aiProviderId;
      invalidateAIProviderDisplays(aiProviderID ? [aiProviderID] : undefined);
      ensureAIProviderDisplays([activeAIProviderReference], true);
    };
    window.addEventListener('quartet:ai-provider-catalog-changed', refresh);
    return () => window.removeEventListener('quartet:ai-provider-catalog-changed', refresh);
  }, [activeAIProviderReference, shareToken]);

  // Schedule resolution for every historical AI Provider reference visible on this
  // page that the current AI Provider list cannot resolve. Share mode never calls
  // the private endpoint — its cache is primed by the public payloads.
  //
  // Not forced: this effect re-runs on every `messages` change (i.e. every SSE
  // delta), and forcing would re-POST each time — whose completion notifies
  // the display cache, re-renders, and runs the effect again. The
  // catalog-changed handler above is the path that must bypass the cache, and
  // it already invalidates the affected ids before asking.
  useEffect(() => {
    if (shareToken) return;
    const listed = new Set(aiProviders.flatMap((a) => [a.type, a.ai_provider_id]));
    const refs: string[] = [];
    if (activeAIProviderReference && !listed.has(activeAIProviderReference)) refs.push(activeAIProviderReference);
    for (const message of messages) {
      if (!message.sessionId) continue;
      const type = getSessionMeta(message.sessionId)?.type;
      if (type && !listed.has(type)) refs.push(type);
    }
    ensureAIProviderDisplays(refs);
  }, [shareToken, aiProviders, activeAIProviderReference, messages, getSessionMeta]);

  const activeAIProviderInfo = peekAIProviderDisplay(activeAIProviderReference);
  const activeAIProviderBlock: 'deleted' | 'unknown' | null = (() => {
    if (isReadonly || selectedAIProvider || !activeAIProviderReference || activeAIProviderReference === 'shell') return null;
    if (activeAIProviderInfo?.deleted) return 'deleted';
    return activeAIProviderInfo === null ? 'unknown' : null;
  })();
  const activeAIProviderBlockHint = activeAIProviderBlock
    ? t(activeAIProviderBlock === 'deleted' ? 'chat.aiProviderDeletedHint' : 'chat.aiProviderUnknownHint')
    : undefined;
  const aiProviderUnavailable = aiProviderListLoaded && aiProviderSendDisabled
    && (!isGraph || (!!activeAIProviderReference && activeAIProviderReference !== 'shell'));
  const activeAIProviderName = selectedAIProvider?.display_name || activeAIProviderInfo?.displayName || activeAIProviderReference;
  const aiProviderLabel = activeAIProviderBlock === 'deleted'
    ? t('chat.aiProviderDeletedName', { name: activeAIProviderName })
    : activeAIProviderBlock === 'unknown'
      ? t('chat.unknownAIProvider')
      : aiProviderUnavailable
        ? (activeAIProviderName ? t('chat.aiProviderUnavailableName', { name: activeAIProviderName }) : t('chat.aiProviderUnavailable'))
        : undefined;

  // applyACPConfig pushes a live-config switch to the backend and merges the
  // refreshed selector lists back into the selected AI Provider. When a session is
  // active it switches on that session (and the backend persists it); before a
  // session exists (interactive job not yet sent) it falls back to a Home
  // preview against aiProviderType so the lists still refresh. Rolls back the
  // optimistic pick on failure.
  const applyACPConfig = useCallback(
    async (
      target: ACPConfigTarget,
      change: { model?: string; mode?: string; thoughtLevel?: string },
      rollback: () => void,
    ) => {
      const aiProvider = aiProviders[selectedAIProviderIndex];
      if (!aiProvider || aiProvider.available === false) return;
      setAcpConfigError(null);
      try {
        const state: ACPConfigState = await setACPConfig({
          target,
          sessionId: activeSessionId || undefined,
          aiProviderType: activeSessionId ? undefined : aiProvider.type,
          model: change.model ?? aiProvider.models?.currentModelId,
          mode: target === 'model' ? undefined : change.mode ?? aiProvider.modes?.currentModeId,
          thoughtLevel: target === 'model' ? undefined : change.thoughtLevel ?? aiProvider.thoughtLevels?.currentThoughtLevelId,
        });
        setAIProviders((prev) => prev.map((a, i) =>
          i === selectedAIProviderIndex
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
        console.error(`[JobChat] set ACP ${target} failed:`, err);
      }
    },
    [aiProviders, selectedAIProviderIndex, activeSessionId],
  );

  const handleSelectModel = useCallback((modelId: string) => {
    // Mark manual control so the session-reported model (sessionModelId) stops
    // pinning the selector. Without this, once a session reports its model the
    // tag/dropdown freeze on it and both display and send ignore new picks.
    const aiProvider = aiProviders[selectedAIProviderIndex];
    const prevModelId = aiProvider?.models?.currentModelId;
    if (!aiProvider?.models || modelId === prevModelId) return;
    refreshedAIProviderModelsRef.current.add(`${aiProvider.type}::${modelId}`);
    setHasUserSelected(true);
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedAIProviderIndex && a.models
        ? { ...a, models: { ...a.models, currentModelId: modelId } }
        : a
    ));
    void applyACPConfig('model', { model: modelId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedAIProviderIndex && a.models
          ? { ...a, models: { ...a.models, currentModelId: prevModelId ?? '' } }
          : a
      ));
    });
  }, [aiProviders, selectedAIProviderIndex, applyACPConfig]);

  const handleSelectMode = useCallback((modeId: string) => {
    const aiProvider = aiProviders[selectedAIProviderIndex];
    const prevModeId = aiProvider?.modes?.currentModeId;
    if (!aiProvider?.modes || modeId === prevModeId) return;
    setHasUserSelectedMode(true);
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedAIProviderIndex && a.modes
        ? { ...a, modes: { ...a.modes, currentModeId: modeId } }
        : a
    ));
    void applyACPConfig('mode', { mode: modeId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedAIProviderIndex && a.modes
          ? { ...a, modes: { ...a.modes, currentModeId: prevModeId ?? '' } }
          : a
      ));
    });
  }, [aiProviders, selectedAIProviderIndex, applyACPConfig]);

  const handleSelectThoughtLevel = useCallback((thoughtLevelId: string) => {
    const aiProvider = aiProviders[selectedAIProviderIndex];
    const prevLevelId = aiProvider?.thoughtLevels?.currentThoughtLevelId;
    if (!aiProvider?.thoughtLevels || thoughtLevelId === prevLevelId) return;
    setHasUserSelectedThoughtLevel(true);
    setAIProviders((prev) => prev.map((a, idx) =>
      idx === selectedAIProviderIndex && a.thoughtLevels
        ? { ...a, thoughtLevels: { ...a.thoughtLevels, currentThoughtLevelId: thoughtLevelId } }
        : a
    ));
    void applyACPConfig('thoughtLevel', { thoughtLevel: thoughtLevelId }, () => {
      setAIProviders((prev) => prev.map((a, idx) =>
        idx === selectedAIProviderIndex && a.thoughtLevels
          ? { ...a, thoughtLevels: { ...a.thoughtLevels, currentThoughtLevelId: prevLevelId ?? '' } }
          : a
      ));
    });
  }, [aiProviders, selectedAIProviderIndex, applyACPConfig]);

  const latestGraphSessionId = graphSessions.length > 0 ? graphSessions[graphSessions.length - 1].sessionId : null;
  const shouldFollowMessageListBottom = !isGraph || !activeSessionId || activeSessionId === latestGraphSessionId;
  const messageListScrollContextKey = isGraph
    ? `graph:${existingJobId}:${activeSessionId ?? 'none'}`
    : `chat:${existingJobId}`;

  // In Graph mode the footer duration badge should reflect the whole
  // job, not just the current run that `roundStartedAt` anchors to. Aggregate
  // the same way the Sessions sidebar header does: sum of finished session
  // durations plus a live delta for any still-running session. This keeps the
  // footer consistent with the sidebar and, crucially, keeps the badge in its
  // "running" (non-greyed) state while any session is still in flight — the
  // job-level roundStartedAt/roundFinishedAt fallback greys out as soon as a
  // single node session sets jobFinishedAt, even if other sessions are still
  // running.
  const graphAggregateDuration = useMemo(() => {
    if (!isGraph) return null;
    let baseMs = 0;
    const runningStartedAts: number[] = [];
    for (const s of graphSessions) {
      if (s.durationMs != null) baseMs += s.durationMs;
      if (s.status === 'running' && s.startedAt != null) {
        runningStartedAts.push(s.startedAt);
      }
    }
    return { baseMs, runningStartedAts };
  }, [isGraph, graphSessions]);

  const aiProviderEffectiveModelId = selectedAIProvider ? (selectedAIProvider.models?.currentModelId || selectedAIProvider.model_id) : null;
  const effectiveModelId = hasUserSelected
    ? aiProviderEffectiveModelId
    : sessionModelId ?? aiProviderEffectiveModelId;

  // Commands for the timeline (snap to bottom, leave browsing); the mode
  // itself is not read through this ref. Scrolling only re-renders
  // MessageList, so a ref read during JobChat's render would keep showing
  // whatever was true the last time JobChat happened to re-render — which on
  // an idle conversation is never.
  const messageListControlsRef = useRef<MessageListHandle | null>(null);
  // Pushed up from MessageList whenever the mode changes, so the floating
  // button is driven by real state on both edges: appearing when the user
  // scrolls away from the bottom, disappearing when the list returns to it.
  const [timelineView, setTimelineView] = useState<TimelineViewState>({ browsing: false, hasPending: false });
  const handleTimelineViewChange = useCallback((next: TimelineViewState) => {
    setTimelineView((prev) => (
      prev.browsing === next.browsing && prev.hasPending === next.hasPending ? prev : next
    ));
  }, []);

  const handleSendMessage = useCallback(
    (content: string, imageUrls?: string[], fileAttachments?: FileAttachment[]) => {
      if (!canExecuteJobs || !jobEnable || !selectedAIProvider || selectedAIProvider.available === false) return;
      const targetSessionId = isGraph ? activeSessionId : null;
      // Sending is an explicit "take me to the newest content" gesture: even
      // mid-stream queueing must snap the timeline back to the bottom and
      // leave browsing mode before the optimistic message lands.
      messageListControlsRef.current?.forceFollowAndScrollToBottom();
      // Only interactive mode queues. Graph discussion sends must keep their
      // explicit node sessionId, which the generic queue does not retain.
      if (!isGraph && isLoading) {
        queueMessage({
          content,
          imageUrls,
          fileAttachments,
          modelId: effectiveModelId,
          acpMode: selectedAIProvider.modes?.currentModeId,
          aiProviderType: selectedAIProvider.type,
          acpThoughtLevel: selectedAIProvider.thoughtLevels?.currentThoughtLevelId,
        });
        return;
      }
      sendMessage(content, effectiveModelId, targetSessionId, imageUrls, fileAttachments, selectedAIProvider.modes?.currentModeId, selectedAIProvider.type, selectedAIProvider.thoughtLevels?.currentThoughtLevelId);
    },
    [canExecuteJobs, jobEnable, sendMessage, queueMessage, isLoading, effectiveModelId, isGraph, activeSessionId, selectedAIProvider]
  );

  // Send initial message — only after SSE connection is ready
  useEffect(() => {
    if (!initialMessage || initialMessageSent.current) return;
    // A hook-level error (SSE connect failure, history load failure, …) blocks
    // the dispatch below and never clears itself. The error banner already
    // shows the cause, so release the composer here instead of leaving it
    // disabled forever; if the error later clears this effect re-runs and the
    // dispatch can still proceed.
    if (error) {
      setInitialDispatchPending(false);
      return;
    }
    if (aiProviderListLoaded && aiProviderSendDisabled) {
      setInitialDispatchPending(false);
      return;
    }
    if (!eventsReady) return;
    if (initialAIProviderRefreshPending) return;
    if (isLoadingHistory) return;

    // Interactive mode: send first message (wait for AI Providers to load so aiProviderType is available).
    // bypassCommand=true: the home page builds a Job then hands off to us —
    // if the user typed `/help` on the home page, it must become a normal
    // first message here, not a command dispatch. Commands only apply to
    // messages the user types INSIDE an existing chat.
    if (canExecuteJobs && jobEnable && selectedAIProvider && !aiProviderSendDisabled) {
      initialMessageSent.current = true;
      sendMessage(initialMessage, effectiveModelId, null, initialImageUrls, initialFileAttachments, selectedAIProvider.modes?.currentModeId, selectedAIProvider.type, selectedAIProvider.thoughtLevels?.currentThoughtLevelId, {
        bypassCommand: true,
        optimisticMessageId: initialUserMessage?.id,
        onAccepted: onInitialMessageAccepted,
      }).catch((err) => {
        console.error('Failed to send initial message:', err);
      }).finally(() => setInitialDispatchPending(false));
    }
  }, [aiProviderListLoaded, aiProviderSendDisabled, canExecuteJobs, jobEnable, effectiveModelId, error, eventsReady, initialAIProviderRefreshPending, initialMessage, initialImageUrls, initialFileAttachments, initialUserMessage, isLoadingHistory, onInitialMessageAccepted, sendMessage, selectedAIProvider]);

  const handleNewChat = () => {
    clearMessages();
    if (onBack) onBack();
  };

  const handleNewJob = () => {
    if (!onStartNewChat || !selectedAIProvider || aiProviderSendDisabled) return;
    onStartNewChat(selectedAIProvider.models?.currentModelId || selectedAIProvider.model_id, selectedAIProvider.type, workdir || undefined);
  };

  const handleShare = useCallback(() => {
    if (!existingJobId) return;
    setShareSettingsOpen(true);
    setShareSettingsError(null);
  }, [existingJobId]);

  const saveShareSettings = useCallback(async () => {
    if (!existingJobId) return;
    setShareSettingsSaving(true);
    setShareSettingsError(null);
    try {
      const res = await fetch(`/api/v1/job/${existingJobId}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ showWorkspaceName: shareShowWorkspaceName }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`POST /api/v1/job/${existingJobId}/share returned HTTP ${res.status}${body ? `\n${body}` : ''}`);
      }
      const data = await res.json();
      const token = typeof data.shareToken === 'string' ? data.shareToken.trim() : '';
      if (!token) throw new Error(`POST /api/v1/job/${existingJobId}/share returned an empty shareToken`);
      setJobShareToken(token);
      setShareShowWorkspaceName(data.showWorkspaceName === true);
      // Build share URL
      const url = new URL(window.location.href);
      url.searchParams.set('shareToken', token);
      url.searchParams.delete('sessionId');
      url.searchParams.delete('workspaceId');
      await navigator.clipboard.writeText(url.toString());
      setShareSettingsOpen(false);
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2000);
    } catch (err) {
      console.error('Failed to share job:', err);
      setShareSettingsError(err instanceof Error ? err.message : String(err));
    } finally {
      setShareSettingsSaving(false);
    }
  }, [existingJobId, shareShowWorkspaceName]);

  const handleCopyShareLink = useCallback(async () => {
    if (!jobShareToken) return;
    const url = new URL(window.location.href);
    url.searchParams.set('shareToken', jobShareToken);
    url.searchParams.delete('sessionId');
    url.searchParams.delete('workspaceId');
    await navigator.clipboard.writeText(url.toString());
    setShareCopied(true);
    setTimeout(() => setShareCopied(false), 2000);
  }, [jobShareToken]);

  const handleUnshare = useCallback(async () => {
    if (!existingJobId) return;
    try {
      const res = await fetch(`/api/v1/job/${existingJobId}/unshare`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setJobShareToken(null);
      setShareShowWorkspaceName(false);
    } catch (err) {
      console.error('Failed to unshare job:', err);
    }
  }, [existingJobId]);

  // Title editing: user-initiated rename. Complements the async title
  // auto-generation path — once a user has edited manually we still accept
  // future server-side auto updates the same way, there's no lock-in.
  const startEditTitle = useCallback(() => {
    if (!existingJobId || isReadonly) return;
    setEditingTitleValue(jobTitle || '');
    setTitleEditError(null);
    setIsEditingTitle(true);
  }, [existingJobId, isReadonly, jobTitle]);

  const cancelEditTitle = useCallback(() => {
    setIsEditingTitle(false);
    setEditingTitleValue('');
    setTitleEditError(null);
    setSavingTitle(false);
  }, []);

  const saveEditTitle = useCallback(async () => {
    if (!existingJobId) return;
    const trimmed = editingTitleValue.trim();
    if (!trimmed) {
      setTitleEditError(t('chat.titleEmpty'));
      return;
    }
    if ([...trimmed].length > JOB_TITLE_MAX_LEN) {
      setTitleEditError(t('chat.titleTooLong', { max: JOB_TITLE_MAX_LEN }));
      return;
    }
    if (trimmed === (jobTitle || '').trim()) {
      cancelEditTitle();
      return;
    }
    setSavingTitle(true);
    setTitleEditError(null);
    try {
      const res = await fetch(`/api/v1/job/${existingJobId}/title`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: trimmed }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(body || `HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => ({}));
      const next = typeof data?.title === 'string' && data.title ? data.title : trimmed;
      setJobTitle(next);
      setIsEditingTitle(false);
      setEditingTitleValue('');
    } catch (err) {
      setTitleEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTitle(false);
    }
  }, [existingJobId, editingTitleValue, jobTitle, t, cancelEditTitle, setJobTitle]);

  useEffect(() => {
    if (!isEditingTitle) return;
    // Autofocus + select-all matches the doc ("auto-focuses and selects the
    // original content") so the user can immediately overwrite or extend.
    const el = titleInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [isEditingTitle]);

  // Abort any in-flight edit if we navigate to a different job.
  useEffect(() => {
    setIsEditingTitle(false);
    setEditingTitleValue('');
    setTitleEditError(null);
    setSavingTitle(false);
  }, [existingJobId]);

  // Scroll a specific message bubble into view from the step-outline panel.
  // Bubbles carry data-message-id (see MessageItem); we briefly flash the
  // target so the user sees where they landed.
  const handleJumpToStep = useCallback((messageId: string) => {
    const el = document.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('step-jump-flash');
    window.setTimeout(() => el.classList.remove('step-jump-flash'), 1200);
  }, []);

  return (
    <ServerClockProvider getServerNow={getServerNow}>
    <div className="chatbot-container" data-testid="job-chat" data-job-id={jobId || existingJobId || ''} data-job-mode={isGraph ? 'graph' : 'interactive'} data-loading={isLoading ? 'true' : 'false'}>
      <header className="chatbot-header" data-testid="job-chat-header">
        <div className="header-left">
          {!isReadonly && (
            <BackButton label={t('chat.headerActions.home')} onClick={handleNewChat} />
          )}
          <span className="header-logo">
            {userAvatarUrl ? (
              <img src={userAvatarUrl} alt="" className="header-user-avatar" referrerPolicy="no-referrer" />
            ) : (
              '🤖'
            )}
            {' '}
            {isEditingTitle ? (
              <span className="header-title-edit">
                <input
                  ref={titleInputRef}
                  className={`header-title-input${titleEditError ? ' has-error' : ''}`}
                  data-testid="job-title-input"
                  value={editingTitleValue}
                  onChange={(e) => {
                    setEditingTitleValue(e.target.value);
                    if (titleEditError) setTitleEditError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveEditTitle();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelEditTitle();
                    }
                  }}
                  disabled={savingTitle}
                  maxLength={JOB_TITLE_MAX_LEN * 4}
                  aria-label={t('chat.renameTitle')}
                />
                <button
                  type="button"
                  className="header-title-action save"
                  onClick={() => void saveEditTitle()}
                  disabled={savingTitle || !editingTitleValue.trim()}
                  title={t('chat.titleSave')}
                  data-testid="job-title-save-button"
                >
                  {savingTitle ? (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="9" strokeDasharray="40 20" />
                    </svg>
                  ) : (
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                  )}
                </button>
                <button
                  type="button"
                  className="header-title-action cancel"
                  onClick={cancelEditTitle}
                  disabled={savingTitle}
                  title={t('chat.titleCancel')}
                  data-testid="job-title-cancel-button"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
                {titleEditError && <span className="header-title-error" data-testid="job-title-error">{titleEditError}</span>}
              </span>
            ) : (
              <>
                <span className="header-logo-text">{headerTitle}</span>
                {canManageJobs && existingJobId && (
                  <button
                    type="button"
                    className="header-edit-title-btn"
                    onClick={startEditTitle}
                    title={t('chat.renameTitle')}
                    aria-label={t('chat.renameTitle')}
                    data-testid="job-title-edit-button"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M12 20h9" />
                      <path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4 12.5-12.5z" />
                    </svg>
                  </button>
                )}
              </>
            )}
          </span>
        </div>
        <nav className="header-nav">
          {!isReadonly && (
            <>
              {/* Page-specific buttons (left), kept in their existing relative order. */}
              {isGraph && (
                <button className="graph-session-sidebar-toggle" onClick={() => setGraphSessionSidebarOpen(!graphSessionSidebarOpen)} title="Sessions" data-testid="graph-session-toggle">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <line x1="9" y1="3" x2="9" y2="21" />
                  </svg>
                </button>
              )}
              {canExecuteJobs && <button
                className="header-filebrowser-btn"
                onClick={handleNewJob}
                disabled={aiProviderSendDisabled}
                title="New Chat"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>}
              {canOpenTerminal && (
                <button
                  type="button"
                  className="header-filebrowser-btn header-action-overflow"
                  title={t('terminal.open')}
                  aria-label={t('terminal.open')}
                  onClick={() => setTerminalOpen(true)}
                >
                  <TerminalIcon />
                </button>
              )}
              <button
                className={`header-filebrowser-btn header-action-overflow ${outlineOpen ? 'active' : ''}`}
                onClick={() => setOutlineOpen((v) => !v)}
                title={t('chat.outline.title')}
                data-testid="step-outline-toggle"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="8" y1="6" x2="21" y2="6" />
                  <line x1="8" y1="12" x2="21" y2="12" />
                  <line x1="8" y1="18" x2="21" y2="18" />
                  <line x1="3" y1="6" x2="3.01" y2="6" />
                  <line x1="3" y1="12" x2="3.01" y2="12" />
                  <line x1="3" y1="18" x2="3.01" y2="18" />
                </svg>
              </button>
              {/* Share button */}
              {canShareJobs && (jobShareToken ? (
                <>
                  <button
                    className="header-filebrowser-btn header-action-overflow"
                    onClick={handleShare}
                    title={t('chat.publicShare.settings')}
                    aria-label={t('chat.publicShare.settings')}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.7 1.7 0 00.34 1.88l.06.06-2.12 2.12-.06-.06a1.7 1.7 0 00-1.88-.34 1.7 1.7 0 00-1.03 1.55V20h-3v-.09a1.7 1.7 0 00-1.03-1.55 1.7 1.7 0 00-1.88.34l-.06.06-2.12-2.12.06-.06A1.7 1.7 0 007 14.7a1.7 1.7 0 00-1.55-1.03H5v-3h.45A1.7 1.7 0 007 9.64a1.7 1.7 0 00-.34-1.88L6.6 7.7l2.12-2.12.06.06a1.7 1.7 0 001.88.34A1.7 1.7 0 0011.7 4.4V4h3v.4a1.7 1.7 0 001.03 1.55 1.7 1.7 0 001.88-.34l.06-.06 2.12 2.12-.06.06a1.7 1.7 0 00-.34 1.88 1.7 1.7 0 001.55 1.03H21v3h-.06A1.7 1.7 0 0019.4 15z" />
                    </svg>
                  </button>
                  <button
                    className="header-filebrowser-btn header-action-overflow"
                    onClick={handleCopyShareLink}
                    title={shareCopied ? 'Copied!' : 'Copy share link'}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={shareCopied ? '#22c55e' : 'currentColor'} strokeWidth="2">
                      {shareCopied ? (
                        <path d="M20 6L9 17l-5-5" />
                      ) : (
                        <>
                          <circle cx="18" cy="5" r="3" />
                          <circle cx="6" cy="12" r="3" />
                          <circle cx="18" cy="19" r="3" />
                          <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                          <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                        </>
                      )}
                    </svg>
                  </button>
                  <button
                    className="header-filebrowser-btn header-action-overflow"
                    onClick={handleUnshare}
                    title="Stop sharing"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </>
              ) : (
                <button
                  className="header-filebrowser-btn header-action-overflow"
                  onClick={handleShare}
                  title={shareCopied ? 'Link copied!' : 'Share'}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={shareCopied ? '#22c55e' : 'currentColor'} strokeWidth="2">
                    {shareCopied ? (
                      <path d="M20 6L9 17l-5-5" />
                    ) : (
                      <>
                        <circle cx="18" cy="5" r="3" />
                        <circle cx="6" cy="12" r="3" />
                        <circle cx="18" cy="19" r="3" />
                        <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                        <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                      </>
                    )}
                  </svg>
                </button>
              ))}
              {/* Shared buttons (right): same order as the home page's header. */}
              {onOpenStats && (
                <button
                  className="header-filebrowser-btn header-action-overflow"
                  onClick={onOpenStats}
                  title={t('stats.topbarTooltip')}
                  aria-label={t('stats.topbarTooltip')}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="20" x2="18" y2="10" />
                    <line x1="12" y1="20" x2="12" y2="4" />
                    <line x1="6" y1="20" x2="6" y2="14" />
                  </svg>
                </button>
              )}
              {onOpenGraph && (
                <button
                  className="header-filebrowser-btn header-action-overflow"
                  onClick={onOpenGraph}
                  title="Graph Workflows"
                  aria-label="Graph Workflows"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="5" cy="12" r="2" />
                    <circle cx="12" cy="5" r="2" />
                    <circle cx="19" cy="12" r="2" />
                    <circle cx="12" cy="19" r="2" />
                    <path d="M6.5 10.5 10.5 6.5" />
                    <path d="M13.5 6.5 17.5 10.5" />
                    <path d="M17.5 13.5 13.5 17.5" />
                    <path d="M10.5 17.5 6.5 13.5" />
                  </svg>
                </button>
              )}
              {canWriteFiles && <button
                className={`header-filebrowser-btn header-action-overflow ${instructionsEditorOpen ? 'active' : ''}`}
                onClick={() => setInstructionsEditorOpen(!instructionsEditorOpen)}
                title={t('chat.headerActions.instructions')}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="16" y1="13" x2="8" y2="13" />
                  <line x1="16" y1="17" x2="8" y2="17" />
                  <polyline points="10 9 9 9 8 9" />
                </svg>
              </button>}
              {canReadFiles && <button
                className={`header-filebrowser-btn header-action-overflow ${fileBrowserOpen ? 'active' : ''}`}
                onClick={() => setFileBrowserOpen(!fileBrowserOpen)}
                title="File Browser"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
                </svg>
              </button>}
              {onOpenSettings && (
                <button className="header-settings-btn header-action-overflow" onClick={onOpenSettings} title="Settings" data-testid="settings-open-button">
                  ⚙️
                </button>
              )}
              <div className="header-more" ref={headerMoreRef}>
                <button
                  type="button"
                  className={`header-filebrowser-btn header-more-trigger ${headerMoreOpen ? 'active' : ''}`}
                  onClick={() => setHeaderMoreOpen((open) => !open)}
                  title={t('chat.headerActions.more')}
                  aria-label={t('chat.headerActions.more')}
                  aria-haspopup="menu"
                  aria-expanded={headerMoreOpen}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="1" />
                    <circle cx="19" cy="12" r="1" />
                    <circle cx="5" cy="12" r="1" />
                  </svg>
                </button>
                {headerMoreOpen && (
                  <div className="header-more-menu" role="menu">
                    {canOpenTerminal && (
                      <button
                        type="button"
                        className="header-more-item"
                        role="menuitem"
                        onClick={() => { setHeaderMoreOpen(false); setTerminalOpen(true); }}
                      >
                        <span className="header-more-icon"><TerminalIcon /></span>
                        <span>{t('terminal.open')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`header-more-item ${outlineOpen ? 'active' : ''}`}
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        setOutlineOpen((open) => !open);
                      }}
                    >
                      <span className="header-more-icon">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="8" y1="6" x2="21" y2="6" />
                          <line x1="8" y1="12" x2="21" y2="12" />
                          <line x1="8" y1="18" x2="21" y2="18" />
                          <line x1="3" y1="6" x2="3.01" y2="6" />
                          <line x1="3" y1="12" x2="3.01" y2="12" />
                          <line x1="3" y1="18" x2="3.01" y2="18" />
                        </svg>
                      </span>
                      <span>{t('chat.outline.title')}</span>
                    </button>
                    {canShareJobs && (jobShareToken ? (
                      <>
                        <button
                          type="button"
                          className="header-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            handleShare();
                          }}
                        >
                          <span className="header-more-icon" aria-hidden="true">⚙️</span>
                          <span>{t('chat.publicShare.settings')}</span>
                        </button>
                        <button
                          type="button"
                          className="header-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            void handleCopyShareLink();
                          }}
                        >
                          <span className="header-more-icon">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={shareCopied ? '#22c55e' : 'currentColor'} strokeWidth="2">
                              {shareCopied ? (
                                <path d="M20 6L9 17l-5-5" />
                              ) : (
                                <>
                                  <circle cx="18" cy="5" r="3" />
                                  <circle cx="6" cy="12" r="3" />
                                  <circle cx="18" cy="19" r="3" />
                                  <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                                  <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                                </>
                              )}
                            </svg>
                          </span>
                          <span>{shareCopied ? t('common.copySuccess') : t('chat.headerActions.copyShareLink')}</span>
                        </button>
                        <button
                          type="button"
                          className="header-more-item"
                          role="menuitem"
                          onClick={() => {
                            setHeaderMoreOpen(false);
                            void handleUnshare();
                          }}
                        >
                          <span className="header-more-icon">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <line x1="18" y1="6" x2="6" y2="18" />
                              <line x1="6" y1="6" x2="18" y2="18" />
                            </svg>
                          </span>
                          <span>{t('chat.headerActions.stopSharing')}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="header-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          void handleShare();
                        }}
                      >
                        <span className="header-more-icon">
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={shareCopied ? '#22c55e' : 'currentColor'} strokeWidth="2">
                            {shareCopied ? (
                              <path d="M20 6L9 17l-5-5" />
                            ) : (
                              <>
                                <circle cx="18" cy="5" r="3" />
                                <circle cx="6" cy="12" r="3" />
                                <circle cx="18" cy="19" r="3" />
                                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                              </>
                            )}
                          </svg>
                        </span>
                        <span>{shareCopied ? t('common.copySuccess') : t('chat.headerActions.share')}</span>
                      </button>
                    ))}
                    {onOpenStats && (
                      <button
                        type="button"
                        className="header-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          onOpenStats();
                        }}
                      >
                        <span className="header-more-icon">
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="18" y1="20" x2="18" y2="10" />
                            <line x1="12" y1="20" x2="12" y2="4" />
                            <line x1="6" y1="20" x2="6" y2="14" />
                          </svg>
                        </span>
                        <span>{t('chat.headerActions.stats')}</span>
                      </button>
                    )}
                    {onOpenGraph && (
                      <button
                        type="button"
                        className="header-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          onOpenGraph();
                        }}
                      >
                        <span className="header-more-icon">
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <circle cx="5" cy="12" r="2" />
                            <circle cx="12" cy="5" r="2" />
                            <circle cx="19" cy="12" r="2" />
                            <circle cx="12" cy="19" r="2" />
                            <path d="M6.5 10.5 10.5 6.5" />
                            <path d="M13.5 6.5 17.5 10.5" />
                            <path d="M17.5 13.5 13.5 17.5" />
                            <path d="M10.5 17.5 6.5 13.5" />
                          </svg>
                        </span>
                        <span>{t('chat.headerActions.graph')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={`header-more-item ${instructionsEditorOpen ? 'active' : ''}`}
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        setInstructionsEditorOpen((open) => !open);
                      }}
                    >
                      <span className="header-more-icon">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                          <polyline points="14 2 14 8 20 8" />
                          <line x1="16" y1="13" x2="8" y2="13" />
                          <line x1="16" y1="17" x2="8" y2="17" />
                          <polyline points="10 9 9 9 8 9" />
                        </svg>
                      </span>
                      <span>{t('chat.headerActions.instructions')}</span>
                    </button>
                    <button
                      type="button"
                      className={`header-more-item ${fileBrowserOpen ? 'active' : ''}`}
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        setFileBrowserOpen((open) => !open);
                      }}
                    >
                      <span className="header-more-icon">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
                        </svg>
                      </span>
                      <span>{t('chat.headerActions.files')}</span>
                    </button>
                    {onOpenSettings && (
                      <button
                        type="button"
                        className="header-more-item"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          onOpenSettings();
                        }}
                      >
                        <span className="header-more-icon" aria-hidden="true">⚙️</span>
                        <span>{t('chat.headerActions.settings')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
          {isReadonly && (
            <button
              className={`header-filebrowser-btn ${outlineOpen ? 'active' : ''}`}
              onClick={() => setOutlineOpen((v) => !v)}
              title={t('chat.outline.title')}
              data-testid="step-outline-toggle"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="8" y1="6" x2="21" y2="6" />
                <line x1="8" y1="12" x2="21" y2="12" />
                <line x1="8" y1="18" x2="21" y2="18" />
                <line x1="3" y1="6" x2="3.01" y2="6" />
                <line x1="3" y1="12" x2="3.01" y2="12" />
                <line x1="3" y1="18" x2="3.01" y2="18" />
              </svg>
            </button>
          )}
        </nav>
      </header>

      {error && (
        <div className="error-banner" data-testid="job-error-banner">
          <span>{error}</span>
          <button onClick={() => { window.location.href = '/'; }}>Back</button>
        </div>
      )}
      {titleGenerationError && (
        <div className="acp-config-error" data-testid="title-generation-error" role="alert">
          <span>{titleGenerationError}</span>
          <button type="button" onClick={clearTitleGenerationError} aria-label="dismiss">×</button>
        </div>
      )}

      {isGraph && (
        <Suspense fallback={
          <div className="jobchat-graph-loading jobchat-loading-text" role="status">
            {t('common.loading')}
          </div>
        }>
          <GraphRunProgress
            jobId={existingJobId}
            runId={graphRunId}
            snapshot={graphRunStatusSnapshot}
            streamError={graphStreamError}
            onSnapshot={applyGraphRunStatusSnapshot}
            readOnly={!canExecuteJobs}
            shareToken={shareToken}
            aiProviders={availableAIProviders}
            canEdit={canExecuteJobs}
            executionBlocked={!!activeAIProviderBlock}
            executionBlockedHint={activeAIProviderBlockHint}
            getSessionAIProviderReference={(sessionId) => getSessionMeta(sessionId)?.type || null}
          />
        </Suspense>
      )}

      {isLoadingHistory && !initialUserMessage && (
        <div className="chatbot-body">
          <div className="chatbot-main">
            <div className="jobchat-loading">
              <svg className="jobchat-loading-spinner" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M21 12a9 9 0 11-6.219-8.56" />
              </svg>
              <span className="jobchat-loading-text">Loading…</span>
            </div>
          </div>
        </div>
      )}

      {(!isLoadingHistory || initialUserMessage) && (
      <div className={`chatbot-body ${isGraph ? 'graph-layout' : ''} ${graphSessionSidebarOpen ? 'graph-session-sidebar-open' : ''}`} data-testid="job-chat-body">
        {/* Session sidebar for Graph node conversations. */}
        {isGraph && (
          <>
            <div className="graph-session-sidebar-overlay" onClick={() => setGraphSessionSidebarOpen(false)} />
            <GraphSessionSidebar
              sessions={graphSessions}
              status={graphSessionStatus}
              activeSessionId={activeSessionId}
              onSelectSession={(id) => {
                setActiveSessionId(id);
                setGraphSessionSidebarOpen(false);
                // Update URL with sessionId for sharing
                const url = new URL(window.location.href);
                url.searchParams.set('sessionId', id);
                window.history.replaceState({}, '', url.toString());
              }}
            />
          </>
        )}
        <div className="chatbot-main">
          {/*
            The timeline viewport is the button's positioning context: anchored
            to the message list itself, the floating button always sits right
            above the composer, whatever height the composer currently has.
          */}
          <div className="timeline-viewport">
          {isGraph && activeSessionId && graphSessionLoadError ? (
            <div className="graph-session-load-error" role="alert">
              <strong>{t('chat.sessionLoadFailed')}</strong>
              <pre>{graphSessionLoadError}</pre>
              <button type="button" onClick={retryGraphSessionLoad}>{t('common.retry')}</button>
            </div>
          ) : isGraph && activeSessionId && !loadedSessionIds.has(activeSessionId) ? (
            <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', color: '#888' }}>
              {t('chat.loadingSessionMessages')}
            </div>
          ) : (
          <MessageList
            messages={messages}
            isLoading={isLoading || initialDispatchPending}
            loadingLabel={phaseLabel(activePhase)}
            onSendMessage={canExecuteJobs && !aiProviderSendDisabled ? handleSendMessage : undefined}
            resolveAIProviderForSession={resolveAIProviderForSession}
            jobId={jobId || undefined}
            workdir={workdir || undefined}
            shareToken={shareToken}
            followBottom={shouldFollowMessageListBottom}
            scrollContextKey={messageListScrollContextKey}
            hasMoreEarlier={hasMoreEarlierMessages}
            onNeedEarlier={loadEarlierMessages}
            controlsRef={messageListControlsRef}
            onTimelineViewChange={handleTimelineViewChange}
          />
          )}
          {timelineView.browsing && (
            <div className="timeline-back-to-bottom-layer">
              <button
                type="button"
                className="timeline-back-to-bottom"
                data-testid="timeline-back-to-bottom"
                aria-label={timelineView.hasPending ? t('chat.timeline.newMessages') : t('chat.timeline.backToBottom')}
                onClick={() => {
                  messageListControlsRef.current?.forceFollowAndScrollToBottom();
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M12 5v14M5 12l7 7 7-7" />
                </svg>
                <span>{timelineView.hasPending ? t('chat.timeline.newMessages') : t('chat.timeline.backToBottom')}</span>
              </button>
            </div>
          )}
          </div>
          {acpConfigError && (
            <div className="acp-config-error" data-testid="acp-config-error" role="alert">
              <span>{acpConfigError}</span>
              <button type="button" onClick={() => setAcpConfigError(null)} aria-label="dismiss">×</button>
            </div>
          )}
          {aiProviderListError && (
            <div className="acp-config-error" data-testid="ai-provider-list-error" role="alert">
              <span>{t(aiProviderListError.key, aiProviderListError.params)}</span>
              <button type="button" onClick={() => setAIProviderListError(null)} aria-label="dismiss">×</button>
            </div>
          )}
          {aiProviderUnavailable && selectedAIProvider?.error && (
            <details className="acp-config-error">
              <summary>{t('settings.aiProviders.viewDiagnostics')}</summary>
              <div style={{ whiteSpace: 'pre-wrap' }}>{selectedAIProvider.error}</div>
            </details>
          )}
          {isReadonly ? (
            <div className="public-share-footer" data-testid="public-share-footer">
              <span className="public-share-ai-provider">
                <AIProviderIdentityIcon
                  iconUrl={publicAIProviderIdentity?.iconUrl}
                  displayName={publicAIProviderIdentity?.displayName}
                  shareInfo={shareToken ? { shareToken } : null}
                  className="public-share-ai-provider-icon"
                />
                <span>{publicAIProviderIdentity?.displayName || t('chat.unknownAIProvider')}</span>
              </span>
              <span className="public-share-divider" aria-hidden />
              <span className="public-share-status">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8 12h8M12 8v8" />
                </svg>
                {t('chat.publicShare.readOnly')}
              </span>
              <span className="public-share-divider" aria-hidden />
              <span className="public-share-source">
                {publicWorkspaceName
                  ? t('chat.publicShare.fromWorkspace', { name: publicWorkspaceName })
                  : t('chat.publicShare.sharedConversation')}
              </span>
            </div>
          ) : <ChatInput
            onSend={handleSendMessage}
            onStop={canExecuteJobs ? stopGeneration : undefined}
            isLoading={isLoading}
            // NOTE: deliberately NOT disabled on transient SSE disconnect
            // (!connected). A DOM-disabled textarea blurs itself (killing any
            // in-progress IME composition) and silently eats clicks until the
            // health poll / SSE retry flips connected back — the user just sees
            // "click does nothing". The send path already waits for the event
            // stream (ensureEventStreamReady, 15s timeout) and surfaces errors,
            // so the composer stays editable and only the run is gated.
            disabled={initialDispatchPending || !!activeAIProviderBlock || (isGraph && !(activeSessionId && endedSessionIds.has(activeSessionId)))}
            sendDisabled={aiProviderSendDisabled}
            readOnly={!canExecuteJobs}
            placeholder={activeAIProviderBlockHint ?? (isGraph && !(activeSessionId && endedSessionIds.has(activeSessionId)) ? 'Graph workflow run' : !canExecuteJobs ? 'Read-only mode' : undefined)}
            localHistoryKey={`${workspaceId || 'default'}`}
            localDraftKey={principal ? `user:${encodeURIComponent(principal.user.id)}:job:${encodeURIComponent(jobId || existingJobId)}` : undefined}
            totalTokens={totalTokens}
            tokenUsageEstimated={tokenUsageEstimated}
            usageAIProviderType={usageAIProviderType}
            usageRefreshKey={lastJobFinishedAt}
            canReadStats={canReadStats}
            roundStartedAt={interactiveAccumulatedMs > 0 ? undefined : roundStartedAt}
            roundFinishedAt={interactiveAccumulatedMs > 0 ? undefined : roundFinishedAt}
            totalDurationBaseMs={
              graphAggregateDuration?.baseMs ??
              (interactiveAccumulatedMs > 0
                ? interactiveAccumulatedMs + (roundFinishedAt && roundStartedAt ? roundFinishedAt - roundStartedAt : 0)
                : undefined)
            }
            totalDurationRunningStartedAts={
              graphAggregateDuration?.runningStartedAts ??
              (interactiveAccumulatedMs > 0 && isLoading && roundStartedAt ? [roundStartedAt] : undefined)
            }
            aiProviders={aiProviders}
            selectedAIProviderIndex={selectedAIProviderIndex}
            aiProviderLabel={aiProviderLabel}
            workdir={workdir}
            canReadFiles={canReadFiles}
            workspaceTitle={workspaceTitle}
            workspaceId={workspaceId}
            switchableWorkspaces={canExecuteJobs ? allWorkspaces : undefined}
            onSwitchWorkspace={canExecuteJobs ? onSwitchWorkspaceChat : undefined}
            jobEnable={jobEnable}
            queuedMessages={canExecuteJobs ? queuedMessages : undefined}
            onCancelQueuedMessage={canExecuteJobs ? (id) => cancelQueuedMessage(id).catch((err) => {
                console.error('[messageQueue] delete failed:', err);
              }) : undefined}
            messageQueuePaused={messageQueuePaused}
            messageQueuePauseReason={messageQueuePauseReason || undefined}
            onContinueMessageQueue={canExecuteJobs ? () => {
              void continueMessageQueue().catch((err) => {
                console.error('[messageQueue] continue failed:', err);
              });
            } : undefined}
            canQueueWhileRunning={!isGraph && canExecuteJobs}
            onSelectModel={!aiProviderSendDisabled && selectedAIProvider?.models ? handleSelectModel : undefined}
            onSelectMode={!aiProviderSendDisabled && selectedAIProvider?.modes ? handleSelectMode : undefined}
            onSelectThoughtLevel={!aiProviderSendDisabled && selectedAIProvider?.thoughtLevels ? handleSelectThoughtLevel : undefined}
            favoriteModelIds={prefsForAIProvider(aiProviderPrefs, selectedAIProvider)?.favorite_model_ids}
            overrideModelId={hasUserSelected ? undefined : sessionModelId}
            overrideModeId={hasUserSelectedMode ? undefined : sessionACPMode}
            overrideThoughtLevelId={hasUserSelectedThoughtLevel ? undefined : sessionACPThoughtLevel}
          />}
        </div>

        {outlineOpen && (
          <>
            <div className="step-outline-overlay" onClick={() => setOutlineOpen(false)} />
            <StepOutline
              messages={messages}
              onJump={handleJumpToStep}
              onClose={() => setOutlineOpen(false)}
            />
          </>
        )}

        {canOpenTerminal && terminalOpen && (
          <TerminalDialog target={{ jobId: existingJobId }} workdir={workdir} onClose={() => setTerminalOpen(false)} />
        )}
        {canReadFiles && fileBrowserOpen && createPortal(
          <FileBrowser
            rootPath={workdir}
            jobId={jobId || undefined}
            onClose={() => setFileBrowserOpen(false)}
          />,
          document.body
        )}

        {canWriteFiles && instructionsEditorOpen && workdir && createPortal(
          <WorkspaceInstructionsEditor
            workdir={workdir}
            jobId={jobId || undefined}
            onClose={() => setInstructionsEditorOpen(false)}
          />,
          document.body
        )}

        {shareSettingsOpen && createPortal(
          <div className="share-settings-overlay" onMouseDown={() => !shareSettingsSaving && setShareSettingsOpen(false)}>
            <section className="share-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="share-settings-title" onMouseDown={(event) => event.stopPropagation()}>
              <div className="share-settings-kicker">{t('chat.publicShare.dialogKicker')}</div>
              <h2 id="share-settings-title">{t('chat.publicShare.dialogTitle')}</h2>
              <p>{t('chat.publicShare.dialogDescription')}</p>
              <label className="share-settings-option">
                <input
                  type="checkbox"
                  checked={shareShowWorkspaceName}
                  onChange={(event) => setShareShowWorkspaceName(event.target.checked)}
                  disabled={shareSettingsSaving}
                />
                <span>
                  <strong>{t('chat.publicShare.showWorkspaceName')}</strong>
                  <small>{t('chat.publicShare.showWorkspaceNameHint')}</small>
                </span>
              </label>
              <div className="share-settings-privacy">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                  <rect x="5" y="10" width="14" height="10" rx="2" />
                  <path d="M8 10V7a4 4 0 018 0v3" />
                </svg>
                {t('chat.publicShare.pathNeverShared')}
              </div>
              {shareSettingsError && <pre className="share-settings-error">{shareSettingsError}</pre>}
              <div className="share-settings-actions">
                <button type="button" className="share-settings-cancel" onClick={() => setShareSettingsOpen(false)} disabled={shareSettingsSaving}>{t('common.cancel')}</button>
                <button type="button" className="share-settings-confirm" onClick={() => void saveShareSettings()} disabled={shareSettingsSaving}>
                  {shareSettingsSaving ? t('common.saving') : jobShareToken ? t('chat.publicShare.saveAndCopy') : t('chat.publicShare.createAndCopy')}
                </button>
              </div>
            </section>
          </div>,
          document.body
        )}
      </div>
      )}
    </div>
    </ServerClockProvider>
  );
}
