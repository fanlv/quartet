import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../auth';
import { fetchAIProviderList } from '../api/aiProviders';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { ServerClockProvider } from '../contexts/ServerClock';
import { useAttachmentDrop } from '../hooks/useAttachmentDrop';
import { useComposerMention } from '../hooks/useComposerMention';
import { groupChatRowID, useGroupChatTimeline, type GroupChatPage } from '../hooks/useGroupChatTimeline';
import { useIsMobile } from '../hooks/useIsMobile';
import { useMessageListScrollbarGutter } from '../hooks/useMessageListScrollbarGutter';
import { usePendingAttachments, uploadChatAttachment } from '../hooks/usePendingAttachments';
import { useSentMessageHistoryNavigation } from '../hooks/useSentMessageHistoryNavigation';
import { useTaskList } from '../hooks/useTaskList';
import { MessageRoleEnum, MessageStatusEnum, type AIProviderInfo, type AgentSummary } from '../types';
import { aiProviderConfigurationLabels } from '../utils/aiProviderDisplay';
import { jobListEntryUrl } from '../utils/appRoute';
import { createAgentMention, projectComposerMentions, projectFileMentions, removeAgentMentions } from '../utils/fileMentions';
import { isImeComposing } from '../utils/keyboard';
import { findMessagePresetAIProvider, hasMessagePresetConfiguration, supportsMessagePresetModel, type MessagePreset } from '../utils/messagePresets';
import { appendLocalSentMessage, composerDraftFromHistory, type SentMessageHistoryItem } from '../utils/sentMessageHistory';
import { findMainAgent } from '../utils/agent';
import { AgentAvatar } from './AgentAvatar';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from './AIProviderModelPicker';
import { AIProviderUsageCard } from './AIProviderUsageCard';
import { PendingAttachmentPreviews, UploadedFilePreviews, UploadedImagePreviews } from './AttachmentPreviews';
import { ConfigurationIcon, SendIcon } from './ComposerIcons';
import { FileMention } from './FileMention';
import { MentionPicker } from './MentionPicker';
import { GroupChatReply, type GroupMessage } from './GroupChatReply';
import { HomeNavigation, type HomeNavigationProps } from './HomeNavigation';
import { MessageItem } from './MessageItem';
import { MessagePresetHistoryMenu } from './MessagePresetHistoryMenu';
import { RunningChatSessions, type RunningChatSession } from './RunningChatSessions';
import { ComposerBackdrop } from './SlashCompletion';
import { SystemStatsRings } from './stats/SystemStatsRings';
import { TaskListButton, TaskListDialog } from './TaskListDialog';
import { TimelineBackToBottom } from './TimelineBackToBottom';
import './ChatInput.css';
import './MessageList.css';
import './GroupChatHome.css';

async function requestJSON<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, options);
  const raw = await res.text();
  if (!res.ok) throw new Error(`${options?.method || 'GET'} ${url} — HTTP ${res.status}\n${raw}`);
  try {
    return JSON.parse(raw) as T;
  } catch (cause) {
    throw new Error(`${options?.method || 'GET'} ${url} — HTTP ${res.status}\n${raw}`, { cause });
  }
}

const post = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

function groupPage({ before, revision, runningJobId, signal }: {
  before?: string; revision?: string; runningJobId?: string; signal?: AbortSignal;
}) {
  const params = new URLSearchParams();
  if (before) params.set('before', before);
  if (revision) params.set('revision', revision);
  if (runningJobId) params.set('runningJobId', runningJobId);
  return requestJSON<GroupChatPage>(`/api/v1/job/group-chat?${params}`, { signal });
}

const providerID = (provider: AIProviderInfo) => provider.ai_provider_id || provider.type;

interface ConfigurationChoices {
  primaryId: string;
  aiProviderId?: string;
  modelId?: string;
  thoughtLevel?: string;
}

function agentConfiguration(agent: AgentSummary | undefined, providers: AIProviderInfo[], choices?: ConfigurationChoices) {
  const defaultProvider = providers.find(item => agent?.defaultAIProvider === providerID(item) || agent?.defaultAIProvider === item.type);
  const provider = providers.find(item => providerID(item) === choices?.aiProviderId) || defaultProvider || providers[0];
  const models = provider?.models?.availableModels ?? [];
  const defaultModel = provider === defaultProvider ? agent?.defaultModel : undefined;
  const modelId = choices?.modelId || (models.some(model => model.modelId === defaultModel) ? defaultModel : '') ||
    provider?.models?.currentModelId || provider?.model_id || '';
  const levels = provider?.thoughtLevels?.availableThoughtLevels ?? [];
  const defaultLevel = provider === defaultProvider && !choices?.modelId ? agent?.defaultThoughtLevel : undefined;
  const thoughtLevel = choices?.thoughtLevel ?? ((levels.some(level => level.id === defaultLevel) ? defaultLevel : '') ||
    provider?.thoughtLevels?.currentThoughtLevelId || '');
  return { provider, models, modelId, levels, thoughtLevel };
}

interface SendIntent {
  key: string;
  id: string;
  timestamp: number;
  accepted: boolean;
}

export function GroupChatHome({ active, onOpenConversation, ...navigation }: {
  active: boolean;
  onOpenConversation: (jobId: string, agentId?: string, sessionId?: string) => void;
} & HomeNavigationProps) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const { status: connectionStatus } = useConnectionStatus();
  const isMobile = useIsMobile();
  const canRead = principal?.permissions.includes('job.read') ?? false;
  const canExecute = principal?.permissions.includes('job.execute') ?? false;
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const canReadAgents = principal?.permissions.includes('agent.read') ?? false;
  const canReadStats = principal?.permissions.includes('stats.read') ?? false;
  const canReadAIProviders = principal?.permissions.includes('ai-provider.read') ?? false;
  const attachments = usePendingAttachments(uploadChatAttachment);
  const taskList = useTaskList(canRead && active, { refreshKey: navigation.refreshKey });
  const [agentList, setAgentList] = useState<{ agents: AgentSummary[]; refreshKey?: number }>();
  const [providerCatalog, setProviderCatalog] = useState<AIProviderInfo[]>([]);
  const providers = useMemo(() => providerCatalog.filter(item => item.available !== false), [providerCatalog]);
  const [jobEnabled, setJobEnabled] = useState(false);
  const [draft, setDraft] = useState('');
  const [restoredAttachments, setRestoredAttachments] = useState<Pick<SentMessageHistoryItem, 'imageUrls' | 'fileAttachments'>>({});
  const [targetId, setTargetId] = useState('');
  const [reply, setReply] = useState<GroupMessage>();
  const [configurationChoices, setConfigurationChoices] = useState<ConfigurationChoices>();
  const [replyConfigurationChoices, setReplyConfigurationChoices] = useState<{
    replyId: string; aiProviderId?: string; modelId?: string; thoughtLevel?: string;
  }>();
  const [agentPicker, setAgentPicker] = useState(false);
  const [composing, setComposing] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const intents = useRef(new Map<string, SendIntent>());
  const submitting = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const agentPickerElement = useRef<HTMLDivElement>(null);
  const agentPickerId = useId();
  const {
    timeline, content, rows, visibleRows, head, hasEarlier, loadError, earlierFailure, loadingEarlier, showEarlierButton,
    showBackToBottom, hasPendingUpdates, getServerNow, refresh, onScroll, follow, beginBrowsing, jumpToRow,
    jumpToRunningReply, loadEarlier,
  } = useGroupChatTimeline(active, canRead, groupPage);

  const agents = agentList?.agents ?? [];
  const mainAgent = findMainAgent(agents);
  const projection = useMemo(() => projectComposerMentions(draft, !reply), [draft, reply]);
  const mentionedIds = reply ? [] : [...new Set(projection.mentions.flatMap(item => item.kind === 'agent' ? [item.agentId] : []))];
  const primaryId = mentionedIds[0] ?? targetId;
  const target = primaryId ? agents.find(agent => agent.id === primaryId) : mainAgent;
  const messageContent = removeAgentMentions(draft, projection).trim();
  const workdir = reply?.workdir ?? target?.workdir ?? '';
  const instructionsWorkdir = reply || agentList?.refreshKey === navigation.refreshKey ? workdir : '';
  const agentId = reply?.agentId ?? target?.id;
  const terminalTarget = reply ? { jobId: reply.jobId } : target && { agentId: target.id };
  const restoredImages = restoredAttachments.imageUrls ?? [];
  const restoredFiles = restoredAttachments.fileAttachments ?? [];
  const hasAttachments = attachments.pendingAttachments.length > 0 || restoredImages.length > 0 || restoredFiles.length > 0;
  const { items: historyItems, keyDown: historyKeyDown, reset: resetHistoryNavigation } = useSentMessageHistoryNavigation({
    hasDraft: draft.length > 0 || hasAttachments,
    onRecall: applyHistoryItem,
    onRestore: clearDraft,
  });
  const { isDraggingAttachment, attachmentDropHandlers } = useAttachmentDrop(addAttachments, !active || !canExecute || sending);
  const composer = useComposerMention({
    source: draft,
    setSource: text => {
      resetHistoryNavigation();
      setDraft(text);
    },
    textareaRef: textarea,
    workdir: canReadFiles && !sending ? workdir : '',
    includeAgents: !reply, allowAgentSearch: !reply && !sending,
  });
  const choices = configurationChoices?.primaryId === primaryId ? configurationChoices : undefined;
  const { provider, models, modelId, levels, thoughtLevel } = agentConfiguration(target, providers, choices);
  const activeReplyChoices = reply && replyConfigurationChoices?.replyId === reply.id ? replyConfigurationChoices : undefined;
  const originalReplyProvider = reply && providerCatalog.find(item =>
    providerID(item) === reply.aiProviderId || item.type === reply.aiProviderId);
  const originalReplyProviderId = originalReplyProvider ? providerID(originalReplyProvider) : reply?.aiProviderId;
  const replyProviderOverride = activeReplyChoices?.aiProviderId === originalReplyProviderId ? undefined : activeReplyChoices?.aiProviderId;
  const replyProviderId = replyProviderOverride ?? originalReplyProviderId;
  const quotaProvider = replyProviderOverride
    ? providerCatalog.find(item => providerID(item) === replyProviderOverride)
    : reply ? originalReplyProvider : provider;
  const quotaProviderType = quotaProvider?.type ?? replyProviderId;
  const replyModels = quotaProvider?.models?.availableModels ?? [];
  const replyLevels = quotaProvider?.thoughtLevels?.availableThoughtLevels ?? [];
  const replyModelId = activeReplyChoices?.modelId ?? ((!replyProviderOverride && reply?.modelId) ||
    quotaProvider?.models?.currentModelId || quotaProvider?.model_id || '');
  const replyThoughtLevel = activeReplyChoices?.thoughtLevel ?? ((!replyProviderOverride && reply?.thoughtLevel) ||
    quotaProvider?.thoughtLevels?.currentThoughtLevelId || '');
  const replyConfiguration = aiProviderConfigurationLabels(quotaProvider, replyModelId, replyThoughtLevel);

  useLayoutEffect(() => {
    resetHistoryNavigation();
  }, [active, canExecute, resetHistoryNavigation]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    if (canExecute || canReadAgents) {
      void requestJSON<{ agents: AgentSummary[] }>('/api/v1/agent/list')
        .then(({ agents }) => { if (!cancelled) setAgentList({ agents, refreshKey: navigation.refreshKey }); })
        .catch(err => {
          if (!cancelled) {
            setAgentList(current => current ?? { agents: [] });
            setError(String(err));
          }
        });
    }
    if (canReadAIProviders) void fetchAIProviderList()
      .then(data => { if (!cancelled) { setProviderCatalog(data.aiProviders); setJobEnabled(data.jobEnable); } })
      .catch(err => { if (!cancelled) setError(String(err)); });
    return () => { cancelled = true; };
  }, [active, canExecute, canReadAgents, canReadAIProviders, navigation.refreshKey]);

  const quotaProviderId = quotaProvider ? providerID(quotaProvider) : quotaProviderType;
  const usageRefreshKey = head?.messages.reduce<number | undefined>((last, row) => {
    const matchesProvider = row.aiProviderId && (row.aiProviderId === quotaProviderId || row.aiProviderId === quotaProviderType);
    return matchesProvider && row.role === MessageRoleEnum.ASSISTANT && row.finishedAt
      ? Math.max(last ?? 0, row.finishedAt)
      : last;
  }, undefined);
  const isConnecting = connectionStatus === 'connecting';
  const isLoadingTimeline = isConnecting || (canRead && !head);
  const showTimelineStatus = active && !rows.length && !hasEarlier && !loadError;
  useMessageListScrollbarGutter(timeline, active);

  useEffect(() => {
    setConfigurationChoices(current => current?.primaryId === primaryId ? current : undefined);
  }, [primaryId]);

  const resetTarget = useCallback(() => {
    setReply(undefined);
    setReplyConfigurationChoices(undefined);
    setTargetId('');
    setConfigurationChoices(undefined);
  }, []);

  const startReply = useCallback((row: GroupMessage) => {
    resetTarget();
    setDraft(source => removeAgentMentions(source, projectComposerMentions(source, true)));
    setReply(row);
    setAgentPicker(false);
    textarea.current?.focus();
  }, [resetTarget]);

  function chooseAgent(agent: AgentSummary) {
    setDraft(source => removeAgentMentions(source, projectComposerMentions(source, true)));
    resetTarget();
    setTargetId(agent.id);
    setAgentPicker(false);
    textarea.current?.focus();
  }

  function focusAgentPicker() {
    agentPickerElement.current?.querySelector('button')?.focus({ preventScroll: true });
  }

  function openAgentPicker() {
    if (reply) return;
    composer.close();
    setAgentPicker(true);
    requestAnimationFrame(focusAgentPicker);
  }

  function closeAgentPicker() {
    setAgentPicker(false);
    textarea.current?.focus({ preventScroll: true });
  }

  function applyComposerText(text: string) {
    setDraft(text);
    composer.close();
    setAgentPicker(false);
    requestAnimationFrame(() => {
      const input = textarea.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  function applyHistoryItem(item: SentMessageHistoryItem) {
    const { text, imageUrls, fileAttachments } = composerDraftFromHistory(item);
    attachments.clearAttachments();
    setRestoredAttachments({ imageUrls, fileAttachments });
    applyComposerText(text);
  }

  function applyPreset(preset: MessagePreset) {
    const text = draft ? draft + '\n\n' + preset.content : preset.content;
    resetHistoryNavigation();
    applyComposerText(text);
    if (reply) return;

    const firstMention = projectComposerMentions(text, true).mentions.find(item => item.kind === 'agent');
    const nextPrimaryId = firstMention?.agentId ?? targetId;
    const hasConfiguration = hasMessagePresetConfiguration(preset);
    if (!hasConfiguration && nextPrimaryId === primaryId) return;
    const selected = preset.aiProviderId ? findMessagePresetAIProvider(providers, preset.aiProviderId) : provider;
    if (!selected) {
      if (hasConfiguration) setError(t('chat.presetProviderUnavailable', { id: preset.aiProviderId || t('groupChat.provider') }));
      return;
    }
    if (preset.modelId && !supportsMessagePresetModel(selected, preset.modelId)) {
      setError(t('chat.presetModelUnavailable', { id: preset.modelId, provider: selected.display_name || providerID(selected) }));
      return;
    }
    const nextModel = preset.modelId || (supportsMessagePresetModel(selected, modelId) ? modelId : undefined);
    const sameModel = selected === provider && (nextModel ?? '') === modelId;
    const keepThought = sameModel || selected.thoughtLevels?.availableThoughtLevels.some(level => level.id === thoughtLevel);
    setConfigurationChoices({
      primaryId: nextPrimaryId,
      aiProviderId: providerID(selected),
      modelId: nextModel,
      thoughtLevel: preset.thoughtLevel || (keepThought ? thoughtLevel : undefined),
    });
    if (hasConfiguration) setError('');
  }

  function clearDraft() {
    setDraft('');
    setRestoredAttachments({});
  }

  function addAttachments(files: FileList | null) {
    if (!files?.length) return;
    resetHistoryNavigation();
    return attachments.addAttachments(files);
  }

  async function send() {
    if (submitting.current || !canExecute || attachments.pendingAttachments.some(item => item.uploading || item.error)) return;
    if (!messageContent && !hasAttachments) return;
    if (replyProviderOverride && (!quotaProvider || quotaProvider.available === false)) {
      setError(quotaProvider?.error || t('chat.aiProviderUnavailableName', { name: replyProviderOverride }));
      return;
    }
    if (!reply && !target && !primaryId) {
      setError(t('groupChat.selectMainAgent'));
      return;
    }
    const destinations = reply
      ? [{
        id: reply.agentId, name: reply.agent.name, workdir, jobId: reply.jobId,
        sessionId: replyProviderOverride ? undefined : reply.sessionId,
      }]
      : (mentionedIds.length ? mentionedIds : [primaryId || target?.id || '']).map(id => {
        const agent = agents.find(item => item.id === id);
        const config = agent === target ? { provider, modelId, thoughtLevel } : agentConfiguration(agent, providers);
        const create = agent?.workdir && config.provider && jobEnabled ? {
          groupChat: true, agentId: id, mode: 'interactive', workdir: agent.workdir, aiProviderType: providerID(config.provider),
          modelId: config.modelId, acpThoughtLevel: config.thoughtLevel,
        } : undefined;
        return { id, name: agent?.title || id, workdir: agent?.workdir ?? '', create };
      });
    const unavailable = destinations.filter(destination => !('jobId' in destination) && !destination.create);
    if (unavailable.length) {
      setError(unavailable.map(({ name }) => name + '\n' + t('groupChat.unavailableAgent')).join('\n\n'));
      return;
    }
    if (projection.mentions.some(item => item.kind === 'file' && !destinations.some(({ workdir }) =>
      workdir && item.path.startsWith(workdir.replace(/\/$/, '') + '/')))) {
      setError(t('groupChat.fileOutsideDirectory', { workdir }));
      return;
    }

    const uploaded = attachments.pendingAttachments.flatMap(item => item.uploaded ? [item.uploaded] : []);
    const imageUrls = [...restoredImages, ...uploaded.filter(item => item.isImage).map(item => item.path)];
    const fileAttachments = [
      ...restoredFiles,
      ...uploaded.filter(item => !item.isImage).map(({ path, name, size, mimeType }) => ({ path, name, size, mimeType })),
    ];
    const quote = reply ? [...projectFileMentions(reply.content).text].slice(0, 500).join('') : undefined;
    const message = {
      content: messageContent, imageUrls, fileAttachments, replyTo: reply?.id,
      replyToSessionId: replyProviderOverride ? reply?.sessionId : undefined, quote, type: 'text', role: 'user',
    };

    submitting.current = true;
    setSending(true);
    composer.close();
    setAgentPicker(false);
    setError('');
    try {
      const results = await Promise.allSettled(destinations.map(async destination => {
        const create = 'create' in destination ? destination.create : undefined;
        const existingJob = 'jobId' in destination ? destination.jobId : undefined;
        const sessionId = 'sessionId' in destination ? destination.sessionId : undefined;
        const execution = {
          sessionId,
          aiProviderType: create?.aiProviderType ?? replyProviderOverride,
          modelId: create?.modelId ?? (reply ? replyModelId || undefined : undefined),
          acpThoughtLevel: create?.acpThoughtLevel ?? (reply ? replyThoughtLevel || undefined : undefined),
        };
        const address = JSON.stringify([destination.id, existingJob, sessionId]);
        const key = JSON.stringify([create, message, execution]);
        let intent = intents.current.get(address);
        if (intent?.key !== key) {
          const timestamp = Date.now();
          const id = crypto.randomUUID?.() ?? (timestamp + '-' + Math.random().toString(36).slice(2));
          intent = { key, id, timestamp, accepted: false };
          intents.current.set(address, intent);
        }
        if (intent.accepted) return 'alreadyAccepted';
        const { id, timestamp } = intent;
        const jobId = existingJob || (await requestJSON<{ jobId: string }>('/api/v1/job/create', post({ ...create, clientMessageId: id }))).jobId;
        const endpoint = '/api/v1/job/' + encodeURIComponent(jobId) + '/message';
        const receipt = await requestJSON<{ clientMessageId?: string; messageState?: string }>(endpoint, post({
          ...execution, messages: [{ ...message, id, timestamp }], clientMessageId: id, bypassCommand: true,
        }));
        if (receipt.clientMessageId !== id || receipt.messageState === 'deleted') {
          throw new Error('POST ' + endpoint + '\n' + JSON.stringify(receipt));
        }
        intent.accepted = true;
        return 'accepted';
      }));
      const accepted = results.some(result => result.status === 'fulfilled' && result.value === 'accepted');
      const alreadyAccepted = results.some(result => result.status === 'fulfilled' && result.value === 'alreadyAccepted');
      if (accepted && !alreadyAccepted) {
        appendLocalSentMessage({ content: message.content, imageUrls, fileAttachments });
      }
      const errors = results.flatMap((result, index) => result.status === 'rejected'
        ? [destinations[index].name + '\n' + String(result.reason)] : []);
      if (errors.length) {
        setError(errors.join('\n\n'));
      } else {
        intents.current.clear();
        resetHistoryNavigation();
        clearDraft();
        resetTarget();
        attachments.clearAttachments();
      }
      if (!errors.length || accepted) {
        follow();
        await refresh();
      }
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  const reveal = useCallback((row: GroupMessage, id: string) => {
    const sessionId = row.replyToSessionId ?? row.sessionId;
    const match = rows.find(item => item.jobId === row.jobId && item.sessionId === sessionId &&
      (item.id === id || item.references?.includes(id)));
    if (match) jumpToRow(match);
    else onOpenConversation(row.jobId, row.agentId, sessionId);
  }, [jumpToRow, onOpenConversation, rows]);

  async function openRunningSession(session: RunningChatSession) {
    if (session.mode === 'graph' || session.scheduleId) {
      onOpenConversation(session.jobId, session.agentId, session.sessionId || undefined);
      return;
    }
    try {
      if (await jumpToRunningReply(session) === false) setError(t('groupChat.runningSessions.replyUnavailable'));
    } catch (err) {
      setError(String(err));
    }
  }

  const messageRows = useMemo(() => visibleRows.map(row => {
    const assistant = row.role === MessageRoleEnum.ASSISTANT;
    const replyProvider = providerCatalog.find(item => providerID(item) === row.aiProviderId || item.type === row.aiProviderId);
    const providerName = replyProvider?.display_name || row.aiProviderId;
    const { modelName, thoughtLevelName } = aiProviderConfigurationLabels(replyProvider, row.modelId, row.thoughtLevel);
    const reference = row.replyTo;
    const footerActions = <>
      {row.sessionId && canExecute && <button type="button" className="message-action-btn" disabled={sending}
        title={t('groupChat.reply')} aria-label={t('groupChat.reply')} onClick={() => startReply(row)}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 10l-5 5 5 5M4 15h11a4 4 0 0 0 4-4V6" />
        </svg>
      </button>}
      {row.sessionId && <a className="message-action-btn"
        href={jobListEntryUrl(row.jobId, row.sessionId).href} target="_blank" rel="noopener noreferrer"
        title={t('groupChat.open')} aria-label={t('groupChat.open')}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13 4h7v7m0-7-9 9M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
        </svg>
      </a>}
      {canExecute && (row.state === 'processing' || row.state === 'streaming') && <button type="button" className="message-action-btn"
        title={t('groupChat.stop')} aria-label={t('groupChat.stop')} onClick={() => {
          void requestJSON(`/api/v1/job/${encodeURIComponent(row.jobId)}/stop`, post({}))
            .then(() => refresh()).catch(err => setError(String(err)));
        }}>
        <svg className="group-chat-stop-icon" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
          <rect x="4" y="4" width="16" height="16" rx="2" />
        </svg>
      </button>}
      {canExecute && (row.state === 'paused' || row.state === 'blocked') && <button type="button" className="group-chat-button" onClick={() => {
        void requestJSON(`/api/v1/job/${encodeURIComponent(row.jobId)}/message-queue/continue`, post({}))
          .then(() => refresh()).catch(err => setError(String(err)));
      }}>{t('groupChat.continue')}</button>}
    </>;
    return (
      <article className={assistant ? 'group-chat-message' : 'group-chat-message user'} key={groupChatRowID(row)} id={groupChatRowID(row)} tabIndex={-1}>
        <div className={assistant ? 'group-chat-message-meta assistant-reply-provider' : 'group-chat-message-meta'}>
          <AgentAvatar name={row.agent.name} avatarUrl={row.agent.avatarUrl} color={row.agent.color} size={22} />
          <strong>{assistant ? [row.agent.name, providerName, modelName, thoughtLevelName].filter(Boolean).join(' · ') : `@${row.agent.name}`}</strong>
          {row.agent.deleted && <span>{t('settings.agent.deletedBadge')}</span>}
          {!assistant && row.state && <span className="group-chat-message-state" data-state={row.state}>
            {t(`groupChat.state.${row.state}`, { defaultValue: row.state })}
          </span>}
        </div>
        {!assistant && reference && <button type="button" className="group-chat-reference" onClick={() => reveal(row, reference)}>
          {projectFileMentions(row.quote || t('groupChat.quoted')).text}
        </button>}
        {assistant ? (
          <GroupChatReply row={row} footerActions={footerActions} onBrowse={beginBrowsing} />
        ) : (
          <MessageItem message={{ ...row, role: MessageRoleEnum.USER, createdAt: row.timestamp, status: MessageStatusEnum.Finished }}
            jobId={row.jobId} workdir={row.workdir} footerActions={footerActions} />
        )}
        {row.error && <details className="group-chat-disclosure"><summary>{t('groupChat.errorDetails')}</summary>
          <pre className="group-chat-error-detail">{row.error}</pre>
        </details>}
      </article>
    );
  }), [beginBrowsing, canExecute, providerCatalog, refresh, reveal, sending, startReply, t, visibleRows]);

  const mentionKeyword = composer.open?.kind === 'agent' ? composer.open.keyword.toLocaleLowerCase() : undefined;
  const matchingAgents = mentionKeyword === undefined ? [] : agents.filter(agent =>
    !mentionedIds.includes(agent.id) && agent.title.toLocaleLowerCase().includes(mentionKeyword));
  const targetName = reply?.agent.name ?? target?.title ?? '';
  const sendDisabled = sending || (!messageContent && !hasAttachments) ||
    attachments.pendingAttachments.some(item => item.uploading || item.error);
  if (!active) return null;
  return (
    <section className="group-chat-home" aria-label={t('groupChat.title')} data-testid="group-chat-home">
      <HomeNavigation
        {...navigation}
        homeFileBrowserRoot={agentList || (!canExecute && !canReadAgents) ? mainAgent?.workdir ?? '' : null}
        agentTitle={targetName || t('groupChat.title')}
        agentPicker={canExecute && !reply ? {
          onOpen: openAgentPicker,
          panelId: agentPicker ? agentPickerId : undefined,
          disabled: sending,
        } : undefined}
        instructionsWorkdir={instructionsWorkdir}
        terminalTarget={terminalTarget}
        jobListCache={taskList.cache}
        taskListButton={canRead && <TaskListButton onClick={taskList.open} />}
      />
      {canRead && (
        <ServerClockProvider getServerNow={getServerNow}>
          <RunningChatSessions sessions={head?.runningSessions ?? []} stale={!!loadError}
            onSelect={session => void openRunningSession(session)} />
        </ServerClockProvider>
      )}
      <div className="chatbot-main">
        <div className="group-chat-timeline-region">
          <div className="message-list group-chat-timeline" ref={timeline} onScroll={onScroll}
            role="region" aria-label={t('groupChat.message')} tabIndex={0}>
            <div className="group-chat-rows" ref={content}>
              {messageRows}
            </div>
          </div>
          {showTimelineStatus && (isLoadingTimeline ? (
            <div className="group-chat-loading">
              <div className="group-chat-loading-rows" aria-hidden="true">
                <div className="group-chat-loading-bubble"><span /></div>
                <div className="group-chat-loading-reply">
                  <div className="group-chat-loading-reply-meta"><span /></div>
                  <span />
                  <span />
                </div>
              </div>
              <div className="group-chat-timeline-loading" role="status">
                <span className="group-chat-timeline-spinner" aria-hidden="true" />
                {t(isConnecting ? 'connection.connecting' : 'groupChat.loading')}
              </div>
            </div>
          ) : (
            <div className="group-chat-placeholder">
              <div className="group-chat-placeholder-card">
                <span className="group-chat-placeholder-mark" aria-hidden="true">
                  <span className="group-chat-placeholder-bubble group-chat-placeholder-bubble-back" />
                  <span className="group-chat-placeholder-bubble group-chat-placeholder-bubble-front">
                    <span className="group-chat-placeholder-lines" />
                  </span>
                </span>
                <div className="group-chat-placeholder-copy">
                  <h2>{t(canExecute ? 'groupChat.empty' : 'groupChat.noMessages')}</h2>
                  {canRead && !canExecute && <p>{t('groupChat.autoUpdate')}</p>}
                </div>
              </div>
            </div>
          ))}
          {showBackToBottom && <TimelineBackToBottom hasPending={hasPendingUpdates} onClick={() => {
            follow();
            timeline.current?.focus({ preventScroll: true });
          }} />}
          {(loadingEarlier || showEarlierButton) && (
            <div className="group-chat-history-layer">
              {loadingEarlier ? (
                <div className="group-chat-history-progress" role="status" data-testid="group-chat-loading-earlier">
                  {t('chat.loadingEarlierMessages')}
                </div>
              ) : (
                <button type="button" className="group-chat-button group-chat-history-button"
                  onClick={() => void loadEarlier(true)}>{t('groupChat.older')}</button>
              )}
            </div>
          )}
        </div>
        <div className="chat-input-container group-chat-dock">
          {(loadError || earlierFailure) && <div className="group-chat-error" role="alert">
            <pre className="group-chat-error-detail">{[loadError, earlierFailure?.error].filter(Boolean).join('\n\n')}</pre>
          </div>}
          {error && <div className="group-chat-error" role="alert">
            <pre className="group-chat-error-detail">{error}</pre>
            <button className="chat-btn upload-btn" type="button" aria-label={t('common.close')} onClick={() => setError('')}>×</button>
          </div>}
          {canExecute && <form
            className={`group-chat-composer chat-input-wrapper${isDraggingAttachment ? ' attachment-drag-active' : ''}`}
            onSubmit={event => { event.preventDefault(); void send(); }}
            {...attachmentDropHandlers}
          >
            {isDraggingAttachment && (
              <div className="attachment-drop-overlay" data-testid="attachment-drop-overlay">
                {t('chat.dropAttachment')}
              </div>
            )}
            {(reply || (targetId && !mentionedIds.length && target)) && <div className="group-chat-target">
              <AgentAvatar name={targetName} avatarUrl={reply ? reply.agent.avatarUrl : target?.avatarUrl}
                color={reply ? reply.agent.color : target?.color} size={24} />
              <div className="group-chat-target-info">
                <div className="group-chat-target-line">
                  <strong>{reply ? t('groupChat.replyingTo', { name: targetName, title: reply.title }) : `@${targetName}`}</strong>
                  {workdir && <span className="group-chat-workdir" title={workdir}>{workdir}</span>}
                </div>
                {reply && <div className="group-chat-quote-preview">{projectFileMentions(reply.content).text || t('groupChat.quoted')}</div>}
              </div>
              <button className="chat-btn upload-btn group-chat-dismiss" type="button" disabled={sending} aria-label={t('common.close')}
                onClick={resetTarget}>×</button>
            </div>}
            {agentPicker && <div className="group-chat-picker" role="group" aria-label={t('groupChat.selectAgent')}
              id={agentPickerId} ref={agentPickerElement}
              onKeyDown={event => {
                if (event.key === 'Escape' && !isImeComposing(event)) {
                  event.preventDefault();
                  closeAgentPicker();
                }
              }}>
              <div className="group-chat-picker-options">
                {agents.map(agent => (
                  <button className="group-chat-member" type="button" key={agent.id} onClick={() => chooseAgent(agent)}>
                    <AgentAvatar name={agent.title} size={22} avatarUrl={agent.avatarUrl} color={agent.color} />
                    <span>{agent.title}</span>
                  </button>
                ))}
                {!agents.length && <span className="group-chat-hint" role="status">{t('settings.agent.noAgents')}</span>}
              </div>
              <button type="button" className="chat-btn upload-btn group-chat-dismiss" aria-label={t('common.close')} onClick={closeAgentPicker}>×</button>
            </div>}
            {composer.open?.kind === 'file' && <FileMention listId={composer.listId} keyword={composer.open.keyword} workdir={composer.open.workdir}
              activeIndex={composer.activeIndex} onActiveIndexChange={composer.setActiveIndex} onClose={composer.close} onSelect={composer.select} />}
            {composer.open?.kind === 'agent' && <MentionPicker listId={composer.listId} trigger="@" title={t('groupChat.mentionAgent')}
              activeIndex={composer.activeIndex} onActiveIndexChange={composer.setActiveIndex} onClose={composer.close}
              options={matchingAgents.map(agent => ({
                id: agent.id,
                name: agent.title,
                description: agent.workdir,
                icon: <AgentAvatar name={agent.title} size={28} avatarUrl={agent.avatarUrl} color={agent.color} />,
                onSelect: () => composer.selectMention(createAgentMention(agent.id, agent.title)),
              }))}
              status={t('groupChat.noMatchingAgents')} />}
            <UploadedImagePreviews imageUrls={restoredImages} onRemove={path => {
              resetHistoryNavigation();
              setRestoredAttachments(current => ({ ...current, imageUrls: current.imageUrls?.filter(image => image !== path) }));
            }} />
            <UploadedFilePreviews attachments={restoredFiles} onRemove={path => {
              resetHistoryNavigation();
              setRestoredAttachments(current => ({ ...current, fileAttachments: current.fileAttachments?.filter(file => file.path !== path) }));
            }} />
            <PendingAttachmentPreviews attachments={attachments.pendingAttachments} onRemove={attachments.removeAttachment} />
            {attachments.pendingAttachments.filter(item => item.error).map(item => <pre className="group-chat-error-detail" role="alert" key={item.id}>{item.error}</pre>)}
            <div className={composing ? 'chat-input-editor composing' : 'chat-input-editor'}>
              <ComposerBackdrop input={composer.text} mentions={composer.mentions} backdropRef={backdrop} />
              <textarea {...composer.textareaProps} className="chat-input group-chat-input" ref={textarea} rows={2}
                disabled={sending} aria-label={t('groupChat.message')}
                placeholder={t(reply ? 'groupChat.messagePlaceholder' : primaryId ? 'groupChat.mentionPlaceholder' : 'groupChat.placeholder')}
                value={composer.text}
                onChange={event => {
                  const { value, selectionStart } = event.currentTarget;
                  composer.update(value, selectionStart, (event.nativeEvent as InputEvent).inputType);
                  setAgentPicker(false);
                }}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onScroll={event => { if (backdrop.current) backdrop.current.scrollTop = event.currentTarget.scrollTop; }}
                onPaste={event => { void addAttachments(event.clipboardData.files); }}
                onKeyDown={event => {
                  if (isImeComposing(event) || composer.keyDown(event)) return;
                  if (agentPicker && event.key === 'Escape') {
                    event.preventDefault();
                    closeAgentPicker();
                    return;
                  }
                  if (!agentPicker && !composer.open && historyKeyDown(event)) return;
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    void send();
                  }
                }}
              />
            </div>
            <div className="chat-input-footer" data-testid="chat-input-footer">
              {target && provider && !reply && <div className="chat-input-options">
                <AIProviderPicker label={t('groupChat.provider')} aiProviders={providers} value={providerID(provider)} disabled={sending}
                  onChange={id => setConfigurationChoices({ primaryId, aiProviderId: id })} />
                {!!models.length && <ModelPicker label={t('groupChat.model')} models={models} value={modelId} disabled={sending}
                  onChange={id => setConfigurationChoices({ primaryId, aiProviderId: choices?.aiProviderId, modelId: id })} />}
                {(!!levels.length || !!choices?.thoughtLevel) && <ThoughtLevelPicker label={t('groupChat.thoughtLevel')} levels={levels} value={thoughtLevel}
                  disabled={sending} onChange={id => setConfigurationChoices({ ...choices, primaryId, thoughtLevel: id || undefined })} />}
              </div>}
              {reply && <div className="chat-input-options">
                <AIProviderPicker label={t('groupChat.provider')} aiProviders={providers} value={replyProviderId ?? ''}
                  valueLabel={quotaProvider?.display_name || replyProviderId} disabled={sending}
                  onChange={id => {
                    if (id !== replyProviderId) setReplyConfigurationChoices({ replyId: reply.id, aiProviderId: id });
                  }} />
                {replyModels.length ? <ModelPicker label={t('groupChat.model')} models={replyModels} value={replyModelId} disabled={sending}
                  onChange={id => setReplyConfigurationChoices({ ...activeReplyChoices, replyId: reply.id, modelId: id, thoughtLevel: replyThoughtLevel })} />
                  : replyConfiguration.modelName && <span className="model-tag">
                    <ConfigurationIcon kind="model" />
                    <span>{replyConfiguration.modelName}</span>
                  </span>}
                {replyLevels.length ? <ThoughtLevelPicker label={t('groupChat.thoughtLevel')} levels={replyLevels} value={replyThoughtLevel}
                  disabled={sending} onChange={id => setReplyConfigurationChoices({ ...activeReplyChoices, replyId: reply.id, modelId: replyModelId, thoughtLevel: id })} />
                  : replyConfiguration.thoughtLevelName && <span className="model-tag">
                    <ConfigurationIcon kind="thought" />
                    <span>{replyConfiguration.thoughtLevelName}</span>
                  </span>}
              </div>}
              <div className="chat-input-actions">
                {!reply && <button className="chat-btn upload-btn group-chat-at" type="button" disabled={sending}
                  aria-label={t('groupChat.mentionAgent')} title={t('groupChat.mentionAgent')} aria-expanded={composer.open?.kind === 'agent'}
                  aria-controls={composer.open?.kind === 'agent' ? composer.listId : undefined}
                  onMouseDown={event => event.preventDefault()} onClick={() => { setAgentPicker(false); composer.startAgentMention(); }}>@</button>}
                <MessagePresetHistoryMenu
                  agentId={agentId}
                  disabled={sending}
                  isMobile={isMobile}
                  historyItems={historyItems}
                  onApplyPreset={applyPreset}
                  onApplyHistory={(item) => {
                    resetHistoryNavigation();
                    applyHistoryItem(item);
                  }}
                />
                <input ref={attachmentInput} type="file" hidden multiple disabled={sending} onChange={event => {
                  void addAttachments(event.currentTarget.files); event.currentTarget.value = '';
                }} />
                <button className="chat-btn upload-btn" type="button" disabled={sending}
                  aria-label={t('groupChat.attachment')} title={t('groupChat.attachment')} onClick={() => attachmentInput.current?.click()}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="m21.4 11.6-8.9 8.9a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
                  </svg>
                </button>
                <button className="chat-btn send-btn" type="submit" disabled={sendDisabled} aria-label={t('groupChat.send')} title={t('groupChat.send')}>
                  <SendIcon />
                </button>
              </div>
              {canReadStats && <SystemStatsRings />}
              {canReadAIProviders && quotaProviderType && (
                <AIProviderUsageCard aiProviderType={quotaProviderType} displayName={quotaProvider?.display_name}
                  refreshKey={usageRefreshKey} canSwitchCodexAccount={active && principal?.permissions.includes('ai-provider.manage')} />
              )}
            </div>
          </form>}
        </div>
      </div>
      {taskList.isOpen && <TaskListDialog taskList={taskList} agents={agents} aiProviders={providers} onSelectJob={onOpenConversation} />}
    </section>
  );
}
