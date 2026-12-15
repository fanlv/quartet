import { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { useAuthPrincipal } from '../auth';
import './ChatPage.css';
import './JobChat.css';
import './ChatInput.css';

import { DirPicker } from './DirPicker';
import { AgentAvatar } from './AgentAvatar';
import { type AIProviderInfo, type FileAttachment, type AgentSummary } from '../types';
import { FileMention } from './FileMention';
import { ComposerBackdrop, SlashFloater } from './SlashCompletion';
import { fileMentionPrompt } from '../utils/fileMentions';
import { slashCompletionKeyDown, useSlashCompletion } from '../utils/slashCompletion';
import { DurationBadge } from './DurationBadge';
import { TokenUsageBadge } from './TokenUsageBadge';
import { AIProviderUsageCard } from './AIProviderUsageCard';
import { SystemStatsRings } from './stats/SystemStatsRings';
import { AIProviderPicker, ModelPicker } from './AIProviderModelPicker';
import { ConfigurationIcon, SendIcon } from './ComposerIcons';
import { HomeNavigation } from './HomeNavigation';
import { TaskListButton, TaskListDialog } from './TaskListDialog';
import { MessagePresetHistoryMenu } from './MessagePresetHistoryMenu';
import { appendLocalSentMessage, composerDraftFromHistory, readLocalSentMessages, type SentMessageHistoryItem } from '../utils/sentMessageHistory';
import { copyToClipboard } from '../utils/clipboard';
import { findMessagePresetAIProvider, hasMessagePresetConfiguration, supportsMessagePresetModel, type MessagePreset } from '../utils/messagePresets';
import { useIsMobile } from '../hooks/useIsMobile';
import { useGitBranch } from '../hooks/useGitBranch';
import { uploadChatAttachment, usePendingAttachments, type UploadedAttachment } from '../hooks/usePendingAttachments';
import { PendingAttachmentPreviews, UploadedFilePreviews, UploadedImagePreviews } from './AttachmentPreviews';
import { useTaskList } from '../hooks/useTaskList';
import { agentColor, loadAgentPrefs, migrateAgentPrefsToServer, registerAgentColors, loadLastAIProviderType, LAST_AI_PROVIDER_TYPE_KEY } from '../utils/agent';
import { relinkACPThoughtLevels, setACPConfig, type ACPConfigState, type ACPConfigTarget } from '../utils/acpConfig';
import { fetchAIProviderPrefs, resolveAIProviderDefaults, applyDefaultsToAIProvider, prefsForAIProvider, type AIProviderPrefsMap } from '../utils/aiProviderPrefs';
import { isImeComposing } from '../utils/keyboard';
import { showToast } from '../utils/toast';
import { fetchAvailableAIProviderList } from '../api/aiProviders';
import { useLocalComposerDraft } from '../hooks/useLocalComposerDraft';
import { useComposerMention } from '../hooks/useComposerMention';
import { useAutosizeTextarea } from '../hooks/useAutosizeTextarea';
import { useAttachmentDrop } from '../hooks/useAttachmentDrop';
import { useSentMessageHistoryNavigation } from '../hooks/useSentMessageHistoryNavigation';

interface ChatPageProps {
  onStartChat: (message: string, modelId: string, type: string, workdir?: string, imageUrls?: string[], fileAttachments?: FileAttachment[], acpThoughtLevel?: string) => Promise<boolean>;
  isInitializing?: boolean;
  refreshKey?: number;
  agentWorkdir?: string;
  agentId?: string;
  agentTitle?: string;
  // Switch the current agent from the home page (clicking the Agent
  // tag or picking from the filter dropdown). The page itself doesn't build a
  // new Job — it just updates the URL + currentAgent state via the parent.
  onSelectAgent?: (ws: AgentSummary) => void;
  onSelectJob?: (jobId: string, agentId?: string) => void;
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

async function migrateStoredAIProviderReferences(agentId?: string): Promise<void> {
  try {
    const [listRes, catalogRes, agentRes] = await Promise.all([
      fetch('/api/v1/ai-provider/list'),
      fetch('/api/v1/ai-provider/catalog'),
      fetch('/api/v1/agent/list'),
    ]);
    const [listData, catalogData, agentData] = await Promise.all([listRes.json(), catalogRes.json(), agentRes.json()]);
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
    const agentIds = new Set<string>();
    if (agentId) agentIds.add(agentId);
    for (const agent of Array.isArray(agentData?.agents) ? agentData.agents : []) {
      if (typeof agent?.id === 'string' && agent.id) agentIds.add(agent.id);
    }
    await Promise.all([...agentIds].map(async (id) => {
      await migrateAgentPrefsToServer(id, resolve, modelBelongsToAIProvider);
    }));
  } catch (err) {
    console.warn('[ai-provider-migration] stored reference migration failed:', err);
  }
}

export function ChatPage({ onStartChat, isInitializing, refreshKey, agentWorkdir, agentId, agentTitle, onSelectAgent, onSelectJob, onOpenSettings, onOpenAIProviderSettings, onOpenStats, onOpenGraph, onOpenTimers, onOpenPushMessages }: ChatPageProps) {
  const principal = useAuthPrincipal();
  const canReadJobs = principal?.permissions.includes('job.read') ?? false;
  const canExecuteJobs = principal?.permissions.includes('job.execute') ?? false;
  const canReadAIProviders = principal?.permissions.includes('ai-provider.read') ?? false;
  const canReadConfig = principal?.permissions.includes('config.read') ?? false;
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const canWriteFiles = principal?.permissions.includes('file.write') ?? false;
  const canReadStats = principal?.permissions.includes('stats.read') ?? false;
  const { connected } = useConnectionStatus();
  const { t } = useTranslation();
  const localDraftStorageKey = principal
    ? `quartet:composer_draft:home:${encodeURIComponent(principal.user.id)}:${encodeURIComponent(agentId || 'default')}`
    : null;
  const [composerDraft, setComposerDraft, clearComposerDraft] = useLocalComposerDraft(localDraftStorageKey, {
    // Each agent still keeps its own draft. Switching onto a agent with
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
  const [applyingPresetConfiguration, setApplyingPresetConfiguration] = useState(false);
  const configurationRequest = useRef(0);
  const [aiProviderPrefs, setAIProviderPrefs] = useState<AIProviderPrefsMap>({});
  const [workdir, setWorkdir] = useState('');
  const [showDirPicker, setShowDirPicker] = useState(false);
  const [jobEnable, setJobEnable] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [showThoughtLevelDropdown, setShowThoughtLevelDropdown] = useState(false);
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
  const localHistoryStorageKey = `quartet:sent_history:${agentId || 'default'}`;
  const [historyItems, setHistoryItems] = useState<SentMessageHistoryItem[]>(() => readLocalSentMessages(localHistoryStorageKey));
  const { keyDown: historyKeyDown, reset: resetHistoryNavigation } = useSentMessageHistoryNavigation({
    items: historyItems,
    hasDraft: input.length > 0 || pendingAttachments.length > 0 || pickedImageUrls.length > 0 || pickedFileAttachments.length > 0,
    onRecall: applyHistoryItem,
    onRestore: clearComposerDraft,
  });

  useEffect(() => {
    // When switching agent, load the corresponding history.
    setHistoryItems(readLocalSentMessages(localHistoryStorageKey));
    resetHistoryNavigation();
  }, [localHistoryStorageKey, resetHistoryNavigation]);

  useEffect(() => {
    clearAttachments();
  }, [localDraftStorageKey, clearAttachments]);

  const [allAgents, setAllAgents] = useState<AgentSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/v1/agent/list');
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const list = (data?.agents || []) as AgentSummary[];
        registerAgentColors(list);
        setAllAgents(list);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, [refreshKey]);
  // Keep the agent list in sync with edits made in the Settings panel
  // without relying on the refreshKey round-trip (Settings modal only bumps
  // the key through onSettingsChanged for general settings).
  useEffect(() => {
    const onUpdated = (e: Event) => {
      const ws = (e as CustomEvent).detail as AgentSummary | null;
      if (!ws?.id) return;
      registerAgentColors([ws]);
      setAllAgents((prev) => {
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
      setAllAgents((prev) => prev.filter((w) => w.id !== detail.id));
    };
    const onListUpdated = (e: Event) => {
      const list = (e as CustomEvent).detail as AgentSummary[] | null;
      if (!Array.isArray(list)) return;
      registerAgentColors(list);
      setAllAgents(list);
    };
    window.addEventListener('quartet:agent-updated', onUpdated);
    window.addEventListener('quartet:agent-deleted', onDeleted);
    window.addEventListener('quartet:agent-list-updated', onListUpdated);
    return () => {
      window.removeEventListener('quartet:agent-updated', onUpdated);
      window.removeEventListener('quartet:agent-deleted', onDeleted);
      window.removeEventListener('quartet:agent-list-updated', onListUpdated);
    };
  }, []);

  // Footer agent-tag switcher state. Mirrors the chat-page ChatInput
  // behavior so the "Agent(name) : path" row in the home compose area is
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
  const canSwitchAgentInFooter = !!(onSelectAgent && allAgents.length > 0);
  const activeAgent = allAgents.find((item) => item.id === agentId);
  const missingAgentDir = !!activeAgent && !activeAgent.workdir;
  // Current git branch of the home compose workdir, shown in the agent tag.
  const gitBranch = useGitBranch(workdir, canReadFiles);

  const composerLocked = isInitializing || !jobEnable || !connected;
  const fileMention = useComposerMention({
    source: input,
    setSource: setInput,
    textareaRef,
    workdir: canReadFiles && !composerLocked ? workdir : undefined,
  });
  useAutosizeTextarea(textareaRef, fileMention.text);

  // Slash ("/") completion on the home page: skills only (built-in commands
  // like /agent operate on an existing chat), plus the skill-name chip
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
  } = useSlashCompletion({ setInput, textareaRef, includeCommands: false, agentId });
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
      ++configurationRequest.current;
      setApplyingPresetConfiguration(false);
      setAIProviders([]);
      setAIProvidersLoaded(true);
      setJobEnable(false);
      return;
    }
    const request = JSON.stringify([agentId, agentWorkdir, canReadConfig, refreshKey]);
    if (!connected || loadedAIProviderRequest.current === request) return;
    let cancelled = false;
    const configuration = ++configurationRequest.current;
    setApplyingPresetConfiguration(false);
    setAIProvidersLoaded(false);
    void migrateStoredAIProviderReferences(agentId)
      .then(() => Promise.all([fetchAIProviderList(), canReadConfig ? fetchAIProviderPrefs() : Promise.resolve({})]))
      .then(([{ aiProviders: list, workdir: wd, jobEnable: je }, prefsMap]) => {
      if (cancelled) return;
      loadedAIProviderRequest.current = request;
      setJobEnable(je);
      setAIProviderPrefs(prefsMap);
      setAcpConfigError(null);

      // When a agent is active, stick with its workdir (even if it hasn't
      // been hydrated yet — the server fills it from the agent record on
      // Job create). Falling back to the API default here would display and
      // submit the wrong directory during the hydration window for
      // direct-link / cold-start navigations.
      setWorkdir(agentId ? (agentWorkdir || '') : wd);

      if (list.length > 0) {
        // Agent-level default AI Provider/model takes priority over the last
        // globally-used AI Provider. This is the only path that creates a Job from
        // the home page, so we must consume prefs here — App.handleStartChat's
        // fallback never triggers because this surface always passes a
        // non-empty AI Provider/model down.
        const prefs = loadAgentPrefs(agentId);
        const savedType = loadLastAIProviderType();

        const pickIdx = (id: string | undefined | null) => {
          if (!id) return -1;
          return list.findIndex((a) => a.type === id || a.ai_provider_id === id);
        };

        const defaultIdx = pickIdx(prefs.defaultAIProvider);
        let idx = defaultIdx;
        if (idx < 0 && !agentId) idx = pickIdx(savedType);
        if (idx < 0) idx = 0;

        // Resolve the picked AI Provider's starting model/mode/thought_level via the
        // shared resolver: agent default model > per-ai-provider default >
        // first available. Per-ai-provider defaults replace the old opus auto-pick;
        // a stale saved default falls back to the first entry. Does not persist
        // — per-ai-provider choice is reset each mount by design.
        const nextList = list.map((a, i) => {
          if (i !== idx) return a;
          const resolved = resolveAIProviderDefaults(a, prefsForAIProvider(prefsMap, a), {
            agentDefaultModel: idx === defaultIdx ? prefs.defaultModel : undefined,
          });
          return applyDefaultsToAIProvider(a, resolved);
        });
        const selected = nextList[idx];
        const selectedModelId = selected.models?.currentModelId;
        setAIProviders(nextList);
        setSelectedIndex(idx);
        if (selectedModelId) {
          void relinkACPThoughtLevels(selected.type, selectedModelId).then((state) => {
            if (cancelled || configuration !== configurationRequest.current) return;
            let thoughtLevels = state;
            const preferred = [
              idx === defaultIdx ? prefs.defaultThoughtLevel : undefined,
              prefsForAIProvider(prefsMap, selected)?.default_thought_level,
            ].find((id) => thoughtLevels.availableThoughtLevels.some((level) => level.id === id));
            if (preferred) {
              thoughtLevels = { ...thoughtLevels, currentThoughtLevelId: preferred };
            }
            setAIProviders((prev) => prev.map((aiProvider, aiProviderIndex) =>
              aiProviderIndex === idx && aiProvider.type === selected.type && aiProvider.models?.currentModelId === selectedModelId
                ? { ...aiProvider, thoughtLevels }
                : aiProvider
            ));
          }).catch((err) => {
            if (cancelled || configuration !== configurationRequest.current) return;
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
  }, [canExecuteJobs, canReadAIProviders, canReadConfig, connected, refreshKey, agentWorkdir, agentId]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Don't close dropdowns when clicking inside mobile portal overlays
      if (target.closest?.('.mobile-dropdown-overlay')) return;

      if (thoughtLevelDropdownRef.current && !thoughtLevelDropdownRef.current.contains(target)) {
        setShowThoughtLevelDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const selectedAIProvider = aiProviders[selectedIndex] ?? null;

  // Switch to an AI Provider and apply its per-ai-provider defaults (model/mode/thought).
  // Manual switch uses per-ai-provider defaults only (no agent-model override) so
  // the user's explicit AI Provider choice drives the model; stale defaults fall back
  // to the first available entry via resolveAIProviderDefaults.
  const handleSelectAIProvider = (id: string) => {
    const idx = aiProviders.findIndex(aiProvider => (aiProvider.ai_provider_id || aiProvider.type) === id);
    if (idx === -1) return;
    const request = ++configurationRequest.current;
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
      if (request !== configurationRequest.current) return;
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
      if (request !== configurationRequest.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setAcpConfigError(msg);
      console.error('[ChatPage] refresh selected ACP thought levels failed:', err);
    });
  };

  const applyPresetConfiguration = async (preset: MessagePreset) => {
    if (!hasMessagePresetConfiguration(preset)) return;
    const provider = preset.aiProviderId ? findMessagePresetAIProvider(aiProviders, preset.aiProviderId) : selectedAIProvider;
    if (!provider) {
      setAcpConfigError(t('chat.presetProviderUnavailable', { id: preset.aiProviderId || t('groupChat.provider') }));
      return;
    }
    if (preset.modelId && !supportsMessagePresetModel(provider, preset.modelId)) {
      setAcpConfigError(t('chat.presetModelUnavailable', { id: preset.modelId, provider: provider.display_name || provider.type }));
      return;
    }
    const previousModel = selectedAIProvider?.models?.currentModelId || selectedAIProvider?.model_id || '';
    const previousThought = selectedAIProvider?.thoughtLevels?.currentThoughtLevelId;
    const preferences = prefsForAIProvider(aiProviderPrefs, provider);
    const defaults = resolveAIProviderDefaults(provider, preferences);
    const nextModel = preset.modelId || (supportsMessagePresetModel(provider, previousModel) ? previousModel : '') ||
      defaults.modelId || provider.models?.currentModelId || provider.model_id;
    if (preset.thoughtLevel && !nextModel) {
      setAcpConfigError(t('chat.presetThoughtLevelNeedsModel', { id: preset.thoughtLevel }));
      return;
    }
    if (provider === selectedAIProvider && nextModel === previousModel && !preset.thoughtLevel) return;

    const index = aiProviders.indexOf(provider);
    const request = ++configurationRequest.current;
    setAcpConfigError(null);
    setApplyingPresetConfiguration(true);
    try {
      let selected = applyDefaultsToAIProvider(provider, { modelId: nextModel });
      if (preset.thoughtLevel) {
        const state = await setACPConfig({
          target: 'thoughtLevel', aiProviderType: provider.type, model: nextModel, thoughtLevel: preset.thoughtLevel,
        });
        selected = { ...selected, models: state.models ?? selected.models, thoughtLevels: state.thoughtLevels };
      } else if (provider.models && nextModel) {
        const levels = await relinkACPThoughtLevels(provider.type, nextModel);
        const chosenLevel = [previousThought, preferences?.default_thought_level].find(
          id => levels.availableThoughtLevels.some(level => level.id === id),
        );
        selected = { ...selected, thoughtLevels: { ...levels, currentThoughtLevelId: chosenLevel ?? levels.currentThoughtLevelId } };
      }
      if (request !== configurationRequest.current) return;
      setAIProviders(current => current.map((item, idx) => idx === index ? selected : item));
      setSelectedIndex(index);
    } catch (error) {
      if (request === configurationRequest.current) setAcpConfigError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === configurationRequest.current) setApplyingPresetConfiguration(false);
    }
  };

  // A model switch fetches its thought levels without carrying over the previous selection.
  const applyACPConfig = useCallback(
    async (
      target: ACPConfigTarget,
      idx: number,
      change: { model?: string; thoughtLevel?: string },
      rollback: () => void,
    ) => {
      const aiProvider = aiProviders[idx];
      if (!aiProvider) return;
      const request = ++configurationRequest.current;
      setAcpConfigError(null);
      try {
        const state: ACPConfigState = await setACPConfig({
          target,
          aiProviderType: aiProvider.type,
          model: change.model ?? aiProvider.models?.currentModelId,
          thoughtLevel: target === 'model' ? undefined : change.thoughtLevel ?? aiProvider.thoughtLevels?.currentThoughtLevelId,
        });
        if (request !== configurationRequest.current) return;
        setAIProviders((prev) => prev.map((a, i) =>
          i === idx
            ? {
                ...a,
                models: state.models ?? a.models,
                thoughtLevels: target === 'model' ? state.thoughtLevels : state.thoughtLevels ?? a.thoughtLevels,
              }
            : a
        ));
      } catch (err) {
        if (request !== configurationRequest.current) return;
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

  const submittingRef = useRef(false);
  const handleSubmit = async () => {
    const hasContent = input.trim() || pendingAttachments.length > 0 || pickedImageUrls.length > 0 || pickedFileAttachments.length > 0;
    const allUploaded = pendingAttachments.every((attachment) => attachment.uploaded && !attachment.uploading);
    if (!hasContent || isInitializing || applyingPresetConfiguration || !selectedAIProvider || !jobEnable || missingAgentDir || submittingRef.current) return;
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

    submittingRef.current = true;
    try {
      const accepted = await onStartChat(
        contentToSend,
        selectedAIProvider.models?.currentModelId || selectedAIProvider.model_id,
        selectedAIProvider.type,
        workdir || undefined,
        imageUrls.length > 0 ? imageUrls : undefined,
        fileAttachments.length > 0 ? fileAttachments : undefined,
        selectedAIProvider.thoughtLevels?.currentThoughtLevelId,
      );
      if (!accepted) return;
    } finally {
      submittingRef.current = false;
    }

    const nextHistory = appendLocalSentMessage(localHistoryStorageKey, {
      content: input.trim() || contentToSend,
      imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
      fileAttachments: fileAttachments.length > 0 ? fileAttachments : undefined,
    });
    setHistoryItems(nextHistory);

    clearComposerDraft();
    clearAttachments();
    fileMention.close();
    closeSlash();
    resetHistoryNavigation();
  };

  const handleRemovePickedImage = useCallback((url: string) => {
    setPickedImageUrls((prev) => prev.filter((u) => u !== url));
  }, [setPickedImageUrls]);

  const handleRemovePickedFile = useCallback((path: string) => {
    setPickedFileAttachments((previous) => previous.filter((file) => file.path !== path));
  }, [setPickedFileAttachments]);

  function applyHistoryItem(item: SentMessageHistoryItem) {
    setComposerDraft(composerDraftFromHistory(item));
    clearAttachments();
    fileMention.close();
    closeSlash();
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const { value, selectionStart } = e.currentTarget;
    const mentionActive = fileMention.update(value, selectionStart, (e.nativeEvent as InputEvent).inputType);
    // Any manual edits exit history navigation.
    resetHistoryNavigation();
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

    if (slashPrefix == null && !fileMention.open && historyKeyDown(e)) return;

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

  const taskList = useTaskList(canReadJobs, { prefetch: true, refreshKey });
  return (
    <div className="home-page" data-testid="home-page">
      <HomeNavigation
        agentTitle={agentTitle}
        workdir={workdir}
        instructionsWorkdir={agentWorkdir ?? ''}
        terminalTarget={agentId ? { agentId, workdir: workdir || undefined } : undefined}
        refreshKey={refreshKey}
        jobListCache={taskList.cache}
        onOpenSettings={onOpenSettings}
        onOpenStats={onOpenStats}
        taskListButton={canReadJobs && <TaskListButton onClick={taskList.open} />}
        onOpenGraph={onOpenGraph}
        onOpenTimers={onOpenTimers}
        onOpenPushMessages={onOpenPushMessages}
      />

      {taskList.isOpen && (
        <TaskListDialog
          taskList={taskList}
          agents={allAgents}
          aiProviders={aiProviders}
          onSelectJob={onSelectJob}
        />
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
          <UploadedImagePreviews imageUrls={pickedImageUrls} onRemove={handleRemovePickedImage} />
          <UploadedFilePreviews attachments={pickedFileAttachments} onRemove={handleRemovePickedFile} />
          <SlashFloater items={slashItems} activeIdx={slashActiveIdx} onPick={applySlashItem} onActiveIdxChange={setSlashActiveIdx} />
          <div className={`chat-input-editor${imeComposing ? ' composing' : ''}`}>
            <ComposerBackdrop
              input={fileMention.text}
              mentions={fileMention.mentions}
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
            <div className="chat-input-options" aria-busy={applyingPresetConfiguration}>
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
                  disabled={applyingPresetConfiguration}
                  onChange={handleSelectAIProvider}
                />
              )}
              {selectedAIProvider?.models?.availableModels?.length ? (
                <ModelPicker
                  label={t('chat.selectModel')}
                  value={selectedAIProvider.models.currentModelId}
                  models={selectedAIProvider.models.availableModels}
                  favoriteIds={prefsForAIProvider(aiProviderPrefs, selectedAIProvider)?.favorite_model_ids}
                  disabled={applyingPresetConfiguration}
                  onChange={handleSelectModel}
                />
              ) : null}
              {selectedAIProvider?.thoughtLevels && (selectedAIProvider.thoughtLevels.availableThoughtLevels?.length ?? 0) > 0 && (
                <div className="chat-model-selector" ref={thoughtLevelDropdownRef}>
                  <div
                    className="model-tag"
                    onClick={() => !applyingPresetConfiguration && setShowThoughtLevelDropdown(!showThoughtLevelDropdown)}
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
            </div>
            <div className="chat-input-actions">
              <MessagePresetHistoryMenu
                agentId={agentId}
                disabled={!jobEnable || isInitializing || !aiProvidersLoaded || applyingPresetConfiguration}
                isMobile={isMobile}
                currentInput={fileMention.text}
                historyItems={historyItems}
                onApplyPreset={(preset, mode) => {
                  const { content } = preset;
                  setComposerDraft((current) => ({
                    ...current,
                    text: mode === 'append' && current.text ? `${current.text}\n\n${content}` : content,
                  }));
                  fileMention.close();
                  closeSlash();
                  resetHistoryNavigation();
                  setShowThoughtLevelDropdown(false);
                  void applyPresetConfiguration(preset);
                  requestAnimationFrame(() => {
                    textareaRef.current?.focus();
                    if (textareaRef.current) textareaRef.current.selectionStart = textareaRef.current.selectionEnd = textareaRef.current.value.length;
                  });
                }}
                onApplyHistory={(item) => {
                  resetHistoryNavigation();
                  applyHistoryItem(item);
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
                disabled={(!input.trim() && pendingAttachments.length === 0 && pickedImageUrls.length === 0 && pickedFileAttachments.length === 0) || isInitializing || applyingPresetConfiguration || !selectedAIProvider || !jobEnable || !connected || missingAgentDir || pendingAttachments.some((attachment) => attachment.uploading)}
                aria-label={t('chat.sendMessage')}
                data-testid="home-send-button"
              >
                <SendIcon />
              </button>
            </div>
            {canReadStats && <SystemStatsRings />}
            {selectedAIProvider && (
              <AIProviderUsageCard
                aiProviderType={selectedAIProvider.type}
                displayName={selectedAIProvider.display_name}
                canSwitchCodexAccount={principal?.permissions.includes('ai-provider.manage')}
              />
            )}
          </div>
          {selectedAIProvider && (
            <div
              ref={wsSwitchRef}
              className={`workdir-row ${canSwitchAgentInFooter ? 'switchable' : ''}`}
              data-testid="agent-footer"
              title={
                canSwitchAgentInFooter
                  ? '切换Agent'
                  : `${agentTitle || agentId || ''} : ${workdir}`
              }
              onClick={canSwitchAgentInFooter ? () => setWsSwitchOpen((v) => !v) : undefined}
            >
              {agentId && (
                <span
                  className="workdir-ws-strip"
                  style={{ backgroundColor: agentColor(agentId) }}
                  aria-hidden
                />
              )}
              <AgentAvatar name={agentTitle || agentId || ''} avatarUrl={activeAgent?.avatarUrl} color={agentColor(agentId)} size={20} />
              <span className="workdir-label">{agentTitle || agentId || '—'}</span>
              <span className="workdir-path-branch">
                <code
                  className={`workdir-path${!canSwitchAgentInFooter && jobEnable ? ' clickable' : ''}`}
                  onClick={
                    !canSwitchAgentInFooter && jobEnable
                      ? (e) => { e.stopPropagation(); handleSelectDir(); }
                      : undefined
                  }
                  style={!canSwitchAgentInFooter && jobEnable ? { cursor: 'pointer' } : undefined}
                >
                  {workdir || (missingAgentDir ? t('settings.agent.noWorkdir') : '—')}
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
              {canSwitchAgentInFooter && (
                <span className="dropdown-chevron workdir-switch-caret" data-open={wsSwitchOpen} aria-hidden="true" />
              )}
              <button className="workdir-copy" onClick={(e) => { e.stopPropagation(); copyToClipboard(workdir); }} title="Copy path">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                  <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
                </svg>
              </button>
              {canSwitchAgentInFooter && wsSwitchOpen && wsSwitchRef.current && createPortal(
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
                      {allAgents.map((ws) => (
                        <div
                          key={ws.id}
                          className={`workdir-switch-item ${ws.id === agentId ? 'active' : ''}`}
                          onClick={() => {
                            setWsSwitchOpen(false);
                            if (ws.id !== agentId) onSelectAgent?.(ws);
                          }}
                          title={ws.workdir}
                        >
                          <AgentAvatar name={ws.title || ws.id} avatarUrl={ws.avatarUrl} color={agentColor(ws)} size={22} />
                          <span className="workdir-switch-item-title">{ws.title || ws.id}</span>
                          <span className="workdir-switch-item-path">{ws.workdir || t('settings.agent.noWorkdir')}</span>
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
          basePath={agentWorkdir}
          onConfirm={handleDirConfirm}
          onCancel={() => setShowDirPicker(false)}
        />
      )}
    </div>
  );
}
