import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../auth';
import { fetchAIProviderList } from '../api/aiProviders';
import { ServerClockProvider } from '../contexts/ServerClock';
import { useFileMention } from '../hooks/useFileMention';
import { useIsMobile } from '../hooks/useIsMobile';
import { useMessageListScrollbarGutter } from '../hooks/useMessageListScrollbarGutter';
import { usePendingAttachments, uploadChatAttachment } from '../hooks/usePendingAttachments';
import { useTaskList } from '../hooks/useTaskList';
import { MessageRoleEnum, MessageStatusEnum, type AIProviderInfo, type AgentSummary } from '../types';
import { aiProviderConfigurationLabels } from '../utils/aiProviderDisplay';
import { jobListEntryUrl } from '../utils/appRoute';
import { projectFileMentions } from '../utils/fileMentions';
import { isImeComposing } from '../utils/keyboard';
import { appendLocalSentMessage, readLocalSentMessages, type SentMessageHistoryItem } from '../utils/sentMessageHistory';
import { findMainAgent } from '../utils/agent';
import { AgentAvatar } from './AgentAvatar';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from './AIProviderModelPicker';
import { AIProviderUsageCard } from './AIProviderUsageCard';
import { PendingAttachmentPreviews, UploadedFilePreviews, UploadedImagePreviews } from './AttachmentPreviews';
import { ConfigurationIcon, SendIcon } from './ComposerIcons';
import { FileMention } from './FileMention';
import { GroupChatReply, type GroupMessage } from './GroupChatReply';
import { HomeNavigation, type HomeNavigationProps } from './HomeNavigation';
import { MessageItem } from './MessageItem';
import { MessagePresetHistoryMenu } from './MessagePresetHistoryMenu';
import { RunningChatSessions, type RunningChatSession } from './RunningChatSessions';
import { SystemStatsRings } from './stats/SystemStatsRings';
import { TaskListButton, TaskListDialog } from './TaskListDialog';
import './ChatInput.css';
import './MessageList.css';
import './GroupChatHome.css';

interface GroupPage {
  messages: GroupMessage[];
  nextCursor: string;
  revision: string;
  unchanged?: boolean;
  runningSessions?: RunningChatSession[];
  serverTime?: number;
}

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

function groupPage({ before, revision, signal }: { before?: string; revision?: string; signal?: AbortSignal }) {
  const params = new URLSearchParams();
  if (before) params.set('before', before);
  if (revision) params.set('revision', revision);
  return requestJSON<GroupPage>(`/api/v1/job/group-chat?${params}`, { signal });
}

const providerID = (provider: AIProviderInfo) => provider.ai_provider_id || provider.type;
const groupChatRowID = (row: GroupMessage) => `group-${row.jobId}:${row.sessionId}:${row.id}`;

export function GroupChatHome({ active, onOpenConversation, ...navigation }: {
  active: boolean;
  onOpenConversation: (jobId: string, agentId?: string, sessionId?: string) => void;
} & HomeNavigationProps) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const isMobile = useIsMobile();
  const canRead = principal?.permissions.includes('job.read') ?? false;
  const canExecute = principal?.permissions.includes('job.execute') ?? false;
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const canResolveInstructionsDirectory = principal?.permissions.includes('file.write') &&
    principal.permissions.includes('agent.read');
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
  const [sentHistory, setSentHistory] = useState<{ key: string; items: SentMessageHistoryItem[] }>();
  const [targetId, setTargetId] = useState('');
  const [reply, setReply] = useState<GroupMessage>();
  const [providerChoice, setProviderChoice] = useState('');
  const [modelChoice, setModelChoice] = useState('');
  const [thoughtChoice, setThoughtChoice] = useState('');
  const [agentPicker, setAgentPicker] = useState<{ mentionEnd?: number }>();
  const [pages, setPages] = useState<GroupPage[]>([]);
  const [olderLoading, setOlderLoading] = useState(false);
  const [newMessages, setNewMessages] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [sending, setSending] = useState(false);
  const intent = useRef<{ key: string; id: string; timestamp: number } | undefined>(undefined);
  const submitting = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const agentPickerElement = useRef<HTMLDivElement>(null);
  const agentPickerId = useId();
  const timeline = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const previousLatest = useRef('');
  const scrollMemory = useRef(0);
  const pendingScrollAnchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const revision = useRef<string | undefined>(undefined);
  const refreshGeneration = useRef(0);
  const serverClock = useRef<{ serverTime: number; receivedAt: number } | undefined>(undefined);
  const getServerNow = useCallback(() => {
    const anchor = serverClock.current;
    return anchor ? anchor.serverTime + performance.now() - anchor.receivedAt : Date.now();
  }, []);

  const agents = agentList?.agents ?? [];
  const target = targetId ? agents.find(agent => agent.id === targetId) : findMainAgent(agents);
  const workdir = reply?.workdir ?? target?.workdir ?? '';
  const instructionsWorkdir = reply || agentList?.refreshKey === navigation.refreshKey ? workdir : '';
  const agentId = reply?.agentId ?? target?.id;
  const historyStorageKey = `quartet:sent_history:${agentId || 'default'}`;
  const restoredImages = restoredAttachments.imageUrls ?? [];
  const restoredFiles = restoredAttachments.fileAttachments ?? [];
  const hasAttachments = attachments.pendingAttachments.length > 0 || restoredImages.length > 0 || restoredFiles.length > 0;
  const file = useFileMention({ source: draft, setSource: setDraft, textareaRef: textarea, workdir: canReadFiles ? workdir : '' });
  const defaultProvider = providers.find(item => target?.defaultAIProvider === providerID(item) || target?.defaultAIProvider === item.type);
  const provider = providers.find(item => providerID(item) === providerChoice) || defaultProvider || providers[0];
  const quotaProvider = reply
    ? providerCatalog.find(item => providerID(item) === reply.aiProviderId || item.type === reply.aiProviderId)
    : provider;
  const quotaProviderType = quotaProvider?.type ?? reply?.aiProviderId;
  const models = provider?.models?.availableModels || [];
  const defaultModel = provider && provider === defaultProvider ? target?.defaultModel : undefined;
  const modelId = modelChoice || (models.some(model => model.modelId === defaultModel) ? defaultModel : '') ||
    provider?.models?.currentModelId || provider?.model_id || '';
  const levels = provider?.thoughtLevels?.availableThoughtLevels ?? [];
  const defaultLevel = provider === defaultProvider && !modelChoice ? target?.defaultThoughtLevel : undefined;
  const thoughtLevel = thoughtChoice || (levels.some(level => level.id === defaultLevel) ? defaultLevel : '') ||
    provider?.thoughtLevels?.currentThoughtLevelId || '';
  const replyConfiguration = aiProviderConfigurationLabels(quotaProvider, reply?.modelId, reply?.thoughtLevel);

  useEffect(() => {
    if (!active || !canExecute) return;
    setSentHistory({ key: historyStorageKey, items: readLocalSentMessages(historyStorageKey) });
  }, [active, canExecute, historyStorageKey]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    if (canExecute || canResolveInstructionsDirectory) {
      void requestJSON<{ agents: AgentSummary[] }>('/api/v1/agent/list')
        .then(({ agents }) => { if (!cancelled) setAgentList({ agents, refreshKey: navigation.refreshKey }); })
        .catch(err => { if (!cancelled) setError(String(err)); });
    }
    if (canReadAIProviders) void fetchAIProviderList()
      .then(data => { if (!cancelled) { setProviderCatalog(data.aiProviders); setJobEnabled(data.jobEnable); } })
      .catch(err => { if (!cancelled) setError(String(err)); });
    return () => { cancelled = true; };
  }, [active, canExecute, canReadAIProviders, canResolveInstructionsDirectory, navigation.refreshKey]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!canRead) return;
    const generation = ++refreshGeneration.current;
    try {
      const head = await groupPage({ revision: revision.current, signal });
      if (signal?.aborted || generation !== refreshGeneration.current) return;
      if (head.serverTime) serverClock.current = { serverTime: head.serverTime, receivedAt: performance.now() };
      setLoadError('');
      if (head.unchanged) return;
      revision.current = head.revision;
      setPages(previous => {
        if (previous.length < 2 || head.nextCursor === previous[0].nextCursor) return [head, ...previous.slice(1)];
        const jobs = new Set(head.messages.map(row => row.jobId));
        const older = previous[0].messages.filter(row => !jobs.has(row.jobId));
        const [, next, ...rest] = previous;
        return [head, { ...next, messages: [...older, ...next.messages] }, ...rest];
      });
    } catch (err) {
      if (!signal?.aborted && generation === refreshGeneration.current) setLoadError(String(err));
    }
  }, [canRead]);

  useEffect(() => {
    if (!active || !canRead) return;
    const controller = new AbortController();
    let timer = 0;
    async function tick() {
      if (!document.hidden) await refresh(controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(tick, document.hidden ? 2500 : 1200);
    }
    void tick();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, canRead, refresh]);

  const rows = useMemo(() => {
    const messages = new Map<string, GroupMessage>();
    for (const page of pages.slice().reverse()) {
      for (const message of page.messages) messages.set(groupChatRowID(message), message);
    }
    return [...messages.values()].sort((a, b) => a.timestamp - b.timestamp ||
      Number(a.role === MessageRoleEnum.ASSISTANT) - Number(b.role === MessageRoleEnum.ASSISTANT) ||
      a.id.localeCompare(b.id));
  }, [pages]);
  const latest = rows.at(-1);
  const latestID = latest ? groupChatRowID(latest) : '';
  const quotaProviderId = quotaProvider ? providerID(quotaProvider) : quotaProviderType;
  const usageRefreshKey = pages[0]?.messages.reduce<number | undefined>((last, row) => {
    const matchesProvider = row.aiProviderId && (row.aiProviderId === quotaProviderId || row.aiProviderId === quotaProviderType);
    return matchesProvider && row.role === MessageRoleEnum.ASSISTANT && row.finishedAt
      ? Math.max(last ?? 0, row.finishedAt)
      : last;
  }, undefined);
  const nextCursor = pages.at(-1)?.nextCursor;
  const empty = rows.length === 0 && !nextCursor && !loadError;
  useMessageListScrollbarGutter(timeline, active && !empty);

  useLayoutEffect(() => {
    const node = timeline.current;
    if (!node || !active) return;
    node.scrollTop = scrollMemory.current;
  }, [active]);

  useLayoutEffect(() => {
    const node = timeline.current;
    if (!node || !active) return;
    if (pendingScrollAnchor.current) {
      const { height, top } = pendingScrollAnchor.current;
      pendingScrollAnchor.current = undefined;
      node.scrollTop = top + node.scrollHeight - height;
    } else if (stick.current) {
      node.scrollTop = node.scrollHeight;
    } else if (latestID && latestID !== previousLatest.current) {
      setNewMessages(true);
    }
    previousLatest.current = latestID;
  }, [active, pages, latestID]);

  async function loadOlder() {
    if (!nextCursor || olderLoading) return;
    setOlderLoading(true);
    try {
      const page = await groupPage({ before: nextCursor });
      const node = timeline.current;
      if (node) pendingScrollAnchor.current = { height: node.scrollHeight, top: node.scrollTop };
      setPages(previous => [...previous, page]);
    } catch (err) {
      setError(String(err));
    } finally {
      setOlderLoading(false);
    }
  }

  function resetTarget() {
    setReply(undefined);
    setTargetId('');
    setProviderChoice('');
    setModelChoice('');
    setThoughtChoice('');
  }

  function chooseAgent(agent: AgentSummary) {
    if (reply && !window.confirm(t('groupChat.switchToNew'))) return;
    const mentionEnd = agentPicker?.mentionEnd;
    if (mentionEnd !== undefined && file.text[mentionEnd - 1] === '@') {
      file.replace(mentionEnd - 1, mentionEnd, '');
    }
    resetTarget();
    setTargetId(agent.id);
    setAgentPicker(undefined);
    textarea.current?.focus();
  }

  function focusAgentPicker() {
    agentPickerElement.current?.querySelector('button')?.focus({ preventScroll: true });
  }

  function openAgentPicker() {
    file.close();
    setAgentPicker(current => current ?? {});
    requestAnimationFrame(focusAgentPicker);
  }

  function closeAgentPicker() {
    setAgentPicker(undefined);
    textarea.current?.focus({ preventScroll: true });
  }

  function applyComposerText(text: string) {
    setDraft(text);
    file.close();
    setAgentPicker(undefined);
    requestAnimationFrame(() => {
      const input = textarea.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  async function send() {
    if (submitting.current || !canExecute || attachments.pendingAttachments.some(item => item.uploading || item.error)) return;
    if (!draft.trim() && !hasAttachments) return;
    if (!reply && !target && !targetId) {
      setError(t('groupChat.selectMainAgent'));
      return;
    }
    const create = !reply && target && provider ? {
      groupChat: true, agentId: target.id, mode: 'interactive', aiProviderType: providerID(provider),
      modelId, acpThoughtLevel: thoughtLevel, workdir,
    } : undefined;
    if (!reply && (!create || !jobEnabled || !workdir)) {
      setError(t('groupChat.unavailableAgent'));
      return;
    }
    if (projectFileMentions(draft).mentions.some(({ path }) => !workdir || !path.startsWith(workdir.replace(/\/$/, '') + '/'))) {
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
    const message = { content: draft.trim(), imageUrls, fileAttachments, replyTo: reply?.id, quote, type: 'text', role: 'user' };
    const key = JSON.stringify([create, reply?.jobId, reply?.sessionId, message]);
    if (intent.current?.key !== key) {
      const timestamp = Date.now();
      const id = crypto.randomUUID?.() ?? `${timestamp}-${Math.random().toString(36).slice(2)}`;
      intent.current = { key, id, timestamp };
    }
    const { id, timestamp } = intent.current;
    submitting.current = true;
    setSending(true);
    setError('');
    try {
      const jobId = reply?.jobId || (await requestJSON<{ jobId: string }>('/api/v1/job/create', post({ ...create, clientMessageId: id }))).jobId;
      const receipt = await requestJSON<{ clientMessageId?: string; messageState?: string }>(`/api/v1/job/${encodeURIComponent(jobId)}/message`, post({
        messages: [{ ...message, id, timestamp }], clientMessageId: id, sessionId: reply?.sessionId,
        aiProviderType: create?.aiProviderType, modelId: create?.modelId, acpThoughtLevel: create?.acpThoughtLevel,
        bypassCommand: true,
      }));
      if (receipt.clientMessageId !== id || receipt.messageState === 'deleted') throw new Error(JSON.stringify(receipt));
      const items = appendLocalSentMessage(historyStorageKey, { content: message.content, imageUrls, fileAttachments });
      setSentHistory(current => current?.key === historyStorageKey ? { key: historyStorageKey, items } : current);
      intent.current = undefined;
      stick.current = true;
      setDraft('');
      setRestoredAttachments({});
      resetTarget();
      setAgentPicker(undefined);
      attachments.clearAttachments();
      await refresh();
    } catch (err) {
      setError(String(err));
    } finally {
      submitting.current = false;
      setSending(false);
    }
  }

  function reveal(row: GroupMessage, id: string) {
    const match = rows.find(item => item.jobId === row.jobId && item.sessionId === row.sessionId &&
      (item.id === id || item.references?.includes(id)));
    const element = match && document.getElementById(groupChatRowID(match));
    const scrollport = timeline.current;
    if (element && scrollport) {
      const bounds = element.getBoundingClientRect();
      const viewport = scrollport.getBoundingClientRect();
      stick.current = false;
      scrollport.scrollTop += bounds.top - viewport.top - (scrollport.clientHeight - bounds.height) / 2;
      element.focus({ preventScroll: true });
    } else {
      onOpenConversation(row.jobId, row.agentId, row.sessionId);
    }
  }

  const targetName = reply?.agent.name ?? target?.title ?? '';
  const sendDisabled = sending || (!draft.trim() && !hasAttachments) ||
    attachments.pendingAttachments.some(item => item.uploading || item.error);
  if (!active) return null;
  return (
    <section className="group-chat-home" aria-label={t('groupChat.title')} data-testid="group-chat-home">
      <HomeNavigation
        {...navigation}
        instructionsWorkdir={instructionsWorkdir}
        jobListCache={taskList.cache}
        taskListButton={canRead && <TaskListButton onClick={taskList.open} />}
      />
      {canRead && (
        <ServerClockProvider getServerNow={getServerNow}>
          <RunningChatSessions sessions={pages[0]?.runningSessions ?? []} stale={!!loadError} onOpen={onOpenConversation} />
        </ServerClockProvider>
      )}
      <div className={`chatbot-main group-chat-content${empty ? ' is-empty' : ''}`}>
        <div className="message-list group-chat-timeline" hidden={empty} ref={timeline} onScroll={event => {
          if (!active) return;
          const node = event.currentTarget;
          scrollMemory.current = node.scrollTop;
          stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
          if (stick.current) setNewMessages(false);
        }}>
          <div className="group-chat-rows">
            {nextCursor && <button type="button" className="group-chat-button group-chat-history-button"
              disabled={olderLoading} onClick={() => void loadOlder()}>{t('groupChat.older')}</button>}
            {loadError && <pre className="group-chat-error-detail" role="alert">{loadError}</pre>}
            {rows.map(row => {
              const assistant = row.role === MessageRoleEnum.ASSISTANT;
              const replyProvider = providerCatalog.find(item => providerID(item) === row.aiProviderId || item.type === row.aiProviderId);
              const providerName = replyProvider?.display_name || row.aiProviderId;
              const { modelName, thoughtLevelName } = aiProviderConfigurationLabels(replyProvider, row.modelId, row.thoughtLevel);
              const reference = row.replyTo || row.questionId;
              const footerActions = <>
                {row.sessionId && canExecute && <button type="button" className="message-action-btn" disabled={sending}
                  title={t('groupChat.reply')} aria-label={t('groupChat.reply')} onClick={() => {
                    resetTarget(); setReply(row); setAgentPicker(undefined); textarea.current?.focus();
                  }}>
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
                  {reference && <button type="button" className="group-chat-reference" onClick={() => reveal(row, reference)}>
                    {projectFileMentions(row.quote || row.question || t('groupChat.quoted')).text}
                  </button>}
                  {assistant ? (
                    <GroupChatReply row={row} footerActions={footerActions} onBrowse={() => { stick.current = false; }} />
                  ) : (
                    <MessageItem message={{ ...row, role: MessageRoleEnum.USER, createdAt: row.timestamp, status: MessageStatusEnum.Finished }}
                      jobId={row.jobId} workdir={row.workdir} footerActions={footerActions} />
                  )}
                  {row.error && <details className="group-chat-disclosure"><summary>{t('groupChat.errorDetails')}</summary>
                    <pre className="group-chat-error-detail">{row.error}</pre>
                  </details>}
                </article>
              );
            })}
          </div>
        </div>
        {newMessages && <button type="button" className="group-chat-button group-chat-new-messages" onClick={() => {
          stick.current = true; if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight; setNewMessages(false);
        }}>{t('groupChat.newMessages')}</button>}
        <div className="chat-input-container group-chat-dock">
          {empty && <div className="group-chat-welcome">
            <span className="group-chat-welcome-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15.5 3H5A2 2 0 0 0 3 5v9l3.5-3h9a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Z" />
                <path d="M7.5 14.5v2a2 2 0 0 0 2 2H17l4 3V12a2 2 0 0 0-2-2" />
              </svg>
            </span>
            <h1>{t(canExecute ? 'groupChat.empty' : 'groupChat.noMessages')}</h1>
          </div>}
          {error && <div className="group-chat-error" role="alert">
            <pre className="group-chat-error-detail">{error}</pre>
            <button className="chat-btn upload-btn" type="button" aria-label={t('common.close')} onClick={() => setError('')}>×</button>
          </div>}
          {canExecute && <form className="group-chat-composer chat-input-wrapper" onSubmit={event => { event.preventDefault(); void send(); }}>
            {(reply || (targetId && target)) && <div className="group-chat-target">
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
            {file.open && <FileMention listId={file.listId} keyword={file.open.keyword} workdir={file.open.workdir}
              activeIndex={file.activeIndex} onActiveIndexChange={file.setActiveIndex} onClose={file.close} onSelect={file.select} />}
            <UploadedImagePreviews imageUrls={restoredImages} onRemove={path => {
              setRestoredAttachments(current => ({ ...current, imageUrls: current.imageUrls?.filter(image => image !== path) }));
            }} />
            <UploadedFilePreviews attachments={restoredFiles} onRemove={path => {
              setRestoredAttachments(current => ({ ...current, fileAttachments: current.fileAttachments?.filter(file => file.path !== path) }));
            }} />
            <PendingAttachmentPreviews attachments={attachments.pendingAttachments} onRemove={attachments.removeAttachment} />
            {attachments.pendingAttachments.filter(item => item.error).map(item => <pre className="group-chat-error-detail" role="alert" key={item.id}>{item.error}</pre>)}
            <textarea {...file.textareaProps} className="chat-input group-chat-input" ref={textarea} rows={2} disabled={sending} aria-label={t('groupChat.message')}
              placeholder={t(targetId || reply ? 'groupChat.messagePlaceholder' : 'groupChat.placeholder')} value={file.text}
              onChange={event => {
                const { value, selectionStart } = event.currentTarget;
                const inputType = (event.nativeEvent as InputEvent).inputType;
                file.update(value, selectionStart, inputType);
                const typedMention = inputType !== 'insertFromPaste' && /(?:^|\s)@$/.test(value.slice(0, selectionStart)) &&
                  !file.mentions.some(item => selectionStart > item.start && selectionStart <= item.end);
                setAgentPicker(typedMention ? { mentionEnd: selectionStart } : undefined);
              }}
              onPaste={event => { if (event.clipboardData.files.length) void attachments.addAttachments(event.clipboardData.files); }}
              onKeyDown={event => {
                if (isImeComposing(event) || file.keyDown(event)) return;
                if (agentPicker && event.key === 'Escape') {
                  event.preventDefault();
                  closeAgentPicker();
                }
                if (agentPicker && event.key === 'ArrowDown' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
                  event.preventDefault();
                  focusAgentPicker();
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  if (agentPicker) {
                    if (agents.length) chooseAgent(agents[0]);
                  } else void send();
                }
              }}
            />
            <div className="chat-input-footer" data-testid="chat-input-footer">
              {target && provider && !reply && <div className="chat-input-options">
                <AIProviderPicker label={t('groupChat.provider')} aiProviders={providers} value={providerID(provider)} disabled={sending}
                  onChange={id => { setProviderChoice(id); setModelChoice(''); setThoughtChoice(''); }} />
                {!!models.length && <ModelPicker label={t('groupChat.model')} models={models} value={modelId} disabled={sending}
                  onChange={id => { setModelChoice(id); setThoughtChoice(''); }} />}
                {!!levels.length && <ThoughtLevelPicker label={t('groupChat.thoughtLevel')} levels={levels} value={thoughtLevel}
                  disabled={sending} onChange={setThoughtChoice} />}
              </div>}
              {reply && <div className="chat-input-options">
                {quotaProviderType && <span className="model-tag">
                  <span>{quotaProvider?.display_name || quotaProviderType}</span>
                </span>}
                {replyConfiguration.modelName && <span className="model-tag">
                  <ConfigurationIcon kind="model" />
                  <span>{replyConfiguration.modelName}</span>
                </span>}
                {replyConfiguration.thoughtLevelName && <span className="model-tag">
                  <ConfigurationIcon kind="thought" />
                  <span>{replyConfiguration.thoughtLevelName}</span>
                </span>}
              </div>}
              <div className="chat-input-actions">
                <button className="chat-btn upload-btn group-chat-at" type="button" disabled={sending}
                  aria-label={t('groupChat.selectAgent')} title={t('groupChat.selectAgent')} aria-expanded={!!agentPicker}
                  aria-controls={agentPicker ? agentPickerId : undefined} onClick={openAgentPicker}>@</button>
                <MessagePresetHistoryMenu
                  agentId={agentId}
                  disabled={sending}
                  isMobile={isMobile}
                  currentInput={file.text}
                  historyItems={sentHistory?.key === historyStorageKey ? sentHistory.items : []}
                  onApplyPreset={(content, mode) => {
                    applyComposerText(mode === 'append' && draft ? `${draft}\n\n${content}` : content);
                  }}
                  onApplyHistory={(item) => {
                    const { content, imageUrls, fileAttachments } = item;
                    const attachmentOnly = (content === '[image]' || content === '[file]') &&
                      ((imageUrls?.length ?? 0) + (fileAttachments?.length ?? 0) > 0);
                    attachments.clearAttachments();
                    setRestoredAttachments({ imageUrls, fileAttachments });
                    applyComposerText(attachmentOnly ? '' : content);
                  }}
                />
                <input ref={attachmentInput} type="file" hidden multiple disabled={sending} onChange={event => {
                  void attachments.addAttachments(event.currentTarget.files); event.currentTarget.value = '';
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
                  refreshKey={usageRefreshKey} />
              )}
            </div>
          </form>}
        </div>
      </div>
      {taskList.isOpen && <TaskListDialog taskList={taskList} agents={agents} aiProviders={providers} onSelectJob={onOpenConversation} />}
    </section>
  );
}
