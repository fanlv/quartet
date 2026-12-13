import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useCallback, useState, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Message, MessageRoleEnum, ToolCallStatusEnum, type JobAgentIdentity, type ToolMessage } from '../types';
import { toolActivityKind, toolActivityName, toolActivityTarget, type ToolActivityKind } from '../utils/chatToolActivity';
import { projectChatTimeline, timelineTurnStart, type ReplyProcess } from '../utils/chatTimeline';
import { AIProviderIdentityIcon } from './AIProviderIdentityIcon';
import { AgentAvatar } from './AgentAvatar';
import { DurationBadge } from './DurationBadge';
import { MessageItem } from './MessageItem';
import { ChatActivityIcon } from './ComposerIcons';
import { WelcomeHero } from './WelcomeHero';
import './MessageList.css';

interface MessageListProps {
  messages: Message[];
  isLoading: boolean;
  /** Preparation label before there is model output. */
  loadingLabel?: string;
  onSendMessage?: (message: string, imageUrls?: string[]) => void;
  aiProviderIconUrl?: string;
  aiProviderDisplayName?: string;
  resolveAIProviderForSession?: (sessionId?: string) => { iconUrl?: string; displayName?: string; modelId?: string; thoughtLevelId?: string };
  agent?: JobAgentIdentity;
  jobId?: string;
  workdir?: string;
  shareToken?: string;
  followBottom?: boolean;
  timelineSessionId?: string;
  activeRoundStartedAt?: number;
  scrollContextKey?: string;
  hasMoreEarlier?: boolean;
  onNeedEarlier?: (minimumTurns: number, pageLimit?: number, signal?: AbortSignal) => Promise<number>;
  controlsRef?: React.RefObject<MessageListHandle | null>;
  onTimelineViewChange?: (state: TimelineViewState) => void;
}

/**
 * Timeline mode published to the parent. Mirrors the iOS split: browsing
 * (= free reading, auto-scroll off) vs following (= pinned to the latest
 * message). `hasPending` distinguishes the two floating-button labels:
 * "回到底部" when nothing moved below the fold, "有新消息" once it did.
 */
export interface TimelineViewState {
  browsing: boolean;
  hasPending: boolean;
}

/**
 * Imperative commands exposed to the parent (JobChat) so a single event
 * handler can leave browsing mode and scroll in one go — without waiting for
 * a state round-trip through props. The mode itself travels the other way,
 * through `onTimelineViewChange`.
 */
export interface MessageListHandle {
  /**
   * Leave browsing mode AND scroll to the bottom unconditionally — the
   * explicit "take me to the newest content" gesture (send, floating button).
   */
  forceFollowAndScrollToBottom: () => void;
  jumpToMessage: (messageId: string, thinking?: boolean) => void;
}

const INITIAL_MESSAGE_COUNT = 80;
const EARLIER_TURN_COUNT = 4;
const AUTOMATIC_HISTORY_PAGE_LIMIT = 8;
const TOP_LOAD_THRESHOLD_PX = 48;

interface TimelineWindowState {
  contextKey?: string;
  skippedMessageCount?: number;
}

interface PrependAnchor {
  element: HTMLElement | null;
  messageId?: string;
  top: number;
  scrollHeight: number;
  scrollTop: number;
}

interface EarlierPageRequest {
  anchor: PrependAnchor | null;
  automatic: boolean;
  controller: AbortController;
}

/**
 * First message node that a prepended page pushes down. Pinned round heads are
 * skipped: they stand for a message above the window and stay put across a
 * prepend, so anchoring on one would measure a zero delta and let the reading
 * position jump by the height of the newly inserted page.
 */
function firstMessageElement(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-message-id]:not([data-round-head-pinned]), [data-timeline-anchor]');
}

function findMessageElement(container: HTMLElement, messageId: string): HTMLElement | null {
  const id = CSS.escape(messageId);
  return container.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
    ?? container.querySelector(`[data-collapsed-message-id="${id}"]`)
      ?.parentElement?.querySelector<HTMLElement>('[data-timeline-anchor]')
    ?? null;
}

interface MessageJump {
  messageId: string;
  thinking: boolean;
}

function findJumpTarget(container: HTMLElement, { messageId, thinking }: MessageJump) {
  const message = `[data-message-id="${CSS.escape(messageId)}"]`;
  return container.querySelector<HTMLElement>(thinking ? `${message} .thinking-header` : message);
}

function ReplyProcessSummary({ process, expanded, onToggle }: { process: ReplyProcess; expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const counts = [
    process.thoughts ? t('chat.replyProcess.thoughts', { count: process.thoughts }) : '',
    process.tools ? t('chat.replyProcess.tools', { count: process.tools }) : '',
    process.failures ? t('chat.toolActivity.failedCount', { count: process.failures }) : '',
    process.incomplete ? t('chat.toolActivity.incompleteCount', { count: process.incomplete }) : '',
  ].filter(Boolean).join(' · ');
  const active = process.phase !== undefined;

  return (
    <div className="message-item reply-process chat-activity-item">
      <button
        type="button"
        className="chat-activity-row reply-process-header"
        aria-expanded={expanded}
        data-active={active}
        data-testid="reply-process-header"
        data-timeline-anchor={expanded ? undefined : process.messageIds[0]}
        onClick={onToggle}
      >
        <span className="reply-process-content">
          <span className="reply-process-title">
            <ChatActivityIcon kind={active ? 'running' : 'tool'} className={active ? 'chat-activity-icon activity-running-icon' : 'chat-activity-icon'} />
            <span aria-live="polite">{t(`chat.replyProcess.${process.phase ?? 'title'}`)}</span>
          </span>
          {process.elapsed && (
            <span className="reply-process-elapsed">
              {t('chat.replyProcess.elapsed')}{' '}
              <DurationBadge
                key={process.elapsed.finishedAt ?? 'live'}
                startedAt={process.elapsed.startedAt}
                endedAt={process.elapsed.finishedAt}
                variant="total"
              />
            </span>
          )}
          {counts && <span className="reply-process-counts">{counts}</span>}
        </span>
        <ChatActivityIcon kind="chevron" className="chat-activity-chevron" />
      </button>
      {!expanded && process.messageIds.map((id) => <span key={id} hidden data-collapsed-message-id={id} />)}
    </div>
  );
}

function ToolGroupSummary({ tools, expanded, onToggle }: { tools: ToolMessage[]; expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  const counts = new Map<ToolActivityKind, number>();
  let running: ToolMessage | undefined;
  let failed = 0;
  let incomplete = 0;
  for (const tool of tools) {
    switch (tool.toolCallStatus) {
      case ToolCallStatusEnum.Processing: running = tool; break;
      case ToolCallStatusEnum.Error: failed++; break;
      case ToolCallStatusEnum.Placeholder: incomplete++; break;
      case ToolCallStatusEnum.Success: {
        const kind = toolActivityKind(tool);
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
        break;
      }
    }
  }

  const summary = running
    ? t('chat.toolActivity.active', {
      tool: toolActivityName(running) || t('chat.toolActivity.action.other'),
      target: toolActivityTarget(running, toolActivityKind(running)),
    }).trim()
    : [...counts].map(([kind, count]) => t('chat.toolActivity.summary.' + kind, { count })).join(' · ')
      || t('chat.toolActivity.summary.other', { count: tools.length });

  return (
    <button
      type="button"
      className="chat-activity-row tool-group-header"
      aria-expanded={expanded}
      data-timeline-anchor={expanded ? undefined : tools[0].id}
      onClick={onToggle}
    >
      <ChatActivityIcon kind={running ? 'running' : 'tool'} className={running ? 'chat-activity-icon activity-running-icon' : 'chat-activity-icon'} />
      <span className="tool-group-summary">{summary}</span>
      {failed > 0 && <span>{t('chat.toolActivity.failedCount', { count: failed })}</span>}
      {incomplete > 0 && <span>{t('chat.toolActivity.incompleteCount', { count: incomplete })}</span>}
      {!running && failed === 0 && incomplete === 0 && <ChatActivityIcon kind="success" className="chat-activity-icon" />}
      <ChatActivityIcon kind="chevron" className="chat-activity-chevron" />
    </button>
  );
}

export function MessageList({
  messages,
  isLoading,
  loadingLabel,
  onSendMessage,
  aiProviderIconUrl,
  aiProviderDisplayName,
  resolveAIProviderForSession,
  agent,
  jobId,
  workdir,
  shareToken,
  followBottom = true,
  timelineSessionId,
  activeRoundStartedAt,
  scrollContextKey,
  hasMoreEarlier = false,
  onNeedEarlier,
  controlsRef,
  onTimelineViewChange,
}: MessageListProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const historyControlRef = useRef<HTMLDivElement>(null);
  const lastScrollTopRef = useRef(0);
  const prevIsLoadingRef = useRef(isLoading);
  const prevFollowBottomRef = useRef(followBottom);
  const prevScrollContextKeyRef = useRef<string | undefined>(undefined);
  // Track whether the user has intentionally scrolled away from the bottom.
  // When true, we stop auto-scrolling so the user can read history in peace.
  const userScrolledUpRef = useRef(false);
  const pendingPrependAnchorRef = useRef<PrependAnchor | null>(null);
  const earlierPageRequestRef = useRef<EarlierPageRequest | null>(null);
  // Latest-bubble fingerprint taken the moment browsing started; any drift
  // means new content arrived while the user was reading history.
  const browsingFingerprintRef = useRef<string | null>(null);
  const hasPendingNewMessagesRef = useRef(false);
  // Re-render trigger for the floating-button state; the scroll positions
  // themselves live in refs so scrolling never re-renders the timeline.
  const [, setScrollUiVersion] = useState(0);
  const [timelineWindow, setTimelineWindow] = useState<TimelineWindowState>({
    contextKey: scrollContextKey,
  });
  const [timelineScrollable, setTimelineScrollable] = useState<boolean>();
  const [automaticHistoryPages, setAutomaticHistoryPages] = useState(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [openToolGroups, setOpenToolGroups] = useState(() => new Set<string>());
  const [openToolCalls, setOpenToolCalls] = useState(() => new Set<string>());
  const [openProcesses, setOpenProcesses] = useState(() => new Set<string>());
  const pendingJumpRef = useRef<MessageJump | null>(null);

  // The message list owns the vertical scrollbar while the composer is its
  // sibling. Measure the reserved gutter so both can share the same content
  // edge even when `scrollbar-width: thin` maps to different pixels by browser
  // or platform.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const layout = el?.closest<HTMLElement>('.chatbot-main');
    if (!el || !layout) return;

    const syncScrollbarGutter = () => {
      const value = `${el.offsetWidth - el.clientWidth}px`;
      if (layout.style.getPropertyValue('--message-list-scrollbar-gutter') !== value) {
        layout.style.setProperty('--message-list-scrollbar-gutter', value);
      }
    };
    syncScrollbarGutter();

    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(syncScrollbarGutter);
    observer?.observe(el);
    window.addEventListener('resize', syncScrollbarGutter);

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncScrollbarGutter);
      layout.style.removeProperty('--message-list-scrollbar-gutter');
    };
  }, []);

  // A pinned round head stands for a message that lives ABOVE the loaded
  // window, and pinning exists precisely so the user can still see the message
  // that started the round. It sits at the very front, which is exactly what a
  // tail-anchored window drops first, so keep it out of the quota and always
  // render it. It is not "hidden earlier history" either — the counter below
  // drives the load-earlier affordance and must ignore it.
  let pinnedHeadCount = 0;
  while (pinnedHeadCount < messages.length && messages[pinnedHeadCount].roundHeadPinned === true) pinnedHeadCount++;
  const bodyMessageCount = messages.length - pinnedHeadCount;
  // Once history is revealed, keep its starting point when new rows arrive
  // and when the reader returns to the bottom.
  const fixedSkip = timelineWindow.contextKey === scrollContextKey ? timelineWindow.skippedMessageCount : undefined;
  const skippedMessageCount = fixedSkip != null && fixedSkip < bodyMessageCount
    ? fixedSkip
    : Math.max(0, bodyMessageCount - INITIAL_MESSAGE_COUNT);
  const firstVisibleMessageIndex = timelineTurnStart(
    messages, pinnedHeadCount + skippedMessageCount, pinnedHeadCount, timelineSessionId,
  );
  const hiddenMessageCount = firstVisibleMessageIndex - pinnedHeadCount;
  const hasEarlierHistory = hiddenMessageCount > 0 || (hasMoreEarlier && !!onNeedEarlier);
  const hasTimelineContent = messages.length > 0 || hasEarlierHistory;
  const canScrollTimeline = useCallback(() => {
    const el = containerRef.current;
    if (!el?.clientHeight) return undefined;
    // A history control can itself create overflow in an otherwise short list.
    const controlHeight = historyControlRef.current?.offsetHeight ?? 0;
    return el.scrollHeight - el.clientHeight - controlHeight > 1;
  }, []);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => setTimelineScrollable(canScrollTimeline());
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [canScrollTimeline, hasTimelineContent]);

  const { rows: timelineRows, phase, hasLiveProcess } = useMemo(() => projectChatTimeline([
    ...messages.slice(0, pinnedHeadCount),
    ...messages.slice(firstVisibleMessageIndex),
  ], openProcesses, {
    defaultSessionId: timelineSessionId,
    hasUnloadedEarlier: hasMoreEarlier && firstVisibleMessageIndex === pinnedHeadCount,
    isRunning: isLoading,
    activeRoundStartedAt,
  }), [activeRoundStartedAt, firstVisibleMessageIndex, hasMoreEarlier, isLoading, messages, openProcesses, pinnedHeadCount, timelineSessionId]);
  const shareInfo = useMemo(() => shareToken && jobId ? { shareToken, jobId } : null, [jobId, shareToken]);

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  /**
   * Fingerprint of the latest visible round: which message is last plus how
   * far along it is. New appends change the id; streaming into the same
   * bubble changes the length. Compared against the snapshot taken when the
   * user started browsing to decide between "回到底部" and "有新消息".
   */
  const latestFingerprint = useCallback(() => {
    const last = messages[messages.length - 1];
    if (!last) return '';
    const progress = last.content.length
      + (last.role === MessageRoleEnum.TOOL ? last.toolCallArgs.length : 0)
      + (last.role === MessageRoleEnum.ASSISTANT ? (last.thinkingContent?.length ?? 0) : 0);
    return `${last.id}:${progress}`;
  }, [messages]);

  const markFollowing = useCallback(() => {
    userScrolledUpRef.current = false;
    browsingFingerprintRef.current = null;
    hasPendingNewMessagesRef.current = false;
    pendingPrependAnchorRef.current = null;
    if (earlierPageRequestRef.current) earlierPageRequestRef.current.anchor = null;
    setScrollUiVersion((v) => v + 1);
  }, []);

  const beginBrowsing = useCallback(() => {
    if (userScrolledUpRef.current) return;
    userScrolledUpRef.current = true;
    const request = earlierPageRequestRef.current;
    if (request?.automatic) {
      request.controller.abort();
      earlierPageRequestRef.current = null;
      setLoadingEarlier(false);
    }
    if (fixedSkip !== hiddenMessageCount) {
      setTimelineWindow({ contextKey: scrollContextKey, skippedMessageCount: hiddenMessageCount });
    }
    browsingFingerprintRef.current = latestFingerprint();
    hasPendingNewMessagesRef.current = false;
    setScrollUiVersion((v) => v + 1);
  }, [fixedSkip, hiddenMessageCount, latestFingerprint, scrollContextKey]);

  const forceFollowAndScrollToBottom = useCallback(() => {
    markFollowing();
    scrollToBottom();
  }, [markFollowing, scrollToBottom]);

  const flashMessage = useCallback((element: HTMLElement) => {
    element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    element.classList.add('step-jump-flash');
    window.setTimeout(() => element.classList.remove('step-jump-flash'), 1200);
  }, []);

  const jumpToMessage = useCallback((messageId: string, thinking = false) => {
    const el = containerRef.current;
    if (!el) return;
    const jump = { messageId, thinking };
    const visible = findJumpTarget(el, jump);
    if (visible) {
      flashMessage(visible);
      return;
    }

    const index = messages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    pendingJumpRef.current = jump;
    const isTool = messages[index].role === MessageRoleEnum.TOOL;
    if (thinking || isTool) setOpenProcesses((current) => new Set(current).add(messageId));
    if (isTool) {
      setOpenToolGroups((current) => new Set(current).add(messageId));
    }
    if (index < firstVisibleMessageIndex) {
      setTimelineWindow({ contextKey: scrollContextKey, skippedMessageCount: Math.max(0, index - pinnedHeadCount) });
    }
  }, [firstVisibleMessageIndex, flashMessage, messages, pinnedHeadCount, scrollContextKey]);

  useLayoutEffect(() => {
    if (!pendingJumpRef.current || !containerRef.current) return;
    const target = findJumpTarget(containerRef.current, pendingJumpRef.current);
    pendingJumpRef.current = null;
    if (target) flashMessage(target);
  });

  // Synchronous command API for the send gesture and the floating button.
  useImperativeHandle(controlsRef, () => ({
    forceFollowAndScrollToBottom,
    jumpToMessage,
  }), [forceFollowAndScrollToBottom, jumpToMessage]);

  // Render-time pending-flag maintenance: while browsing, drift between the
  // latest-bubble fingerprint and the browsing snapshot means new content
  // arrived (or kept streaming) below the fold; toggle the flag and request a
  // render so the parent's floating button can swap labels. Runs only when
  // the inputs can actually change: browsing active, fingerprint taken.
  if (userScrolledUpRef.current && browsingFingerprintRef.current != null) {
    const pending = latestFingerprint() !== browsingFingerprintRef.current;
    if (pending !== hasPendingNewMessagesRef.current) {
      hasPendingNewMessagesRef.current = pending;
      setScrollUiVersion((v) => v + 1);
    }
  }

  // Publish the mode to the parent. The refs above are the source of truth
  // and every write to them is paired with a re-render, so reading them here
  // yields the value of the paint being prepared. Notifying through an effect
  // (rather than letting the parent read the refs) is what makes the floating
  // button appear on a conversation that is otherwise idle: a scroll
  // re-renders this component only, never its parent.
  const timelineBrowsing = userScrolledUpRef.current;
  const timelineHasPending = timelineBrowsing && hasPendingNewMessagesRef.current;
  useEffect(() => {
    onTimelineViewChange?.({ browsing: timelineBrowsing, hasPending: timelineHasPending });
  }, [onTimelineViewChange, timelineBrowsing, timelineHasPending]);

  const loadEarlierMessages = useCallback((automatically = false) => {
    const el = containerRef.current;
    if (!el || !hasEarlierHistory || pendingPrependAnchorRef.current || earlierPageRequestRef.current) return;
    if (automatically) setAutomaticHistoryPages((count) => count + 1);

    const element = automatically ? null : firstMessageElement(el);
    const anchor: PrependAnchor | null = automatically ? null : {
      element,
      messageId: element?.dataset.messageId ?? element?.dataset.timelineAnchor,
      top: element ? element.getBoundingClientRect().top - el.getBoundingClientRect().top : 0,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };

    // Reveal whole turns already in memory before spending the network budget.
    let remainingTurns = automatically ? 1 : EARLIER_TURN_COUNT;
    let nextIndex = firstVisibleMessageIndex;
    while (nextIndex > pinnedHeadCount && remainingTurns > 0) {
      nextIndex--;
      if (messages[nextIndex].role === MessageRoleEnum.USER) remainingTurns--;
    }
    const nextSkip = nextIndex - pinnedHeadCount;
    const revealHistory = (restoreAnchor: PrependAnchor | null) => {
      pendingPrependAnchorRef.current = restoreAnchor;
      setTimelineWindow({ contextKey: scrollContextKey, skippedMessageCount: nextSkip });
    };

    if (remainingTurns === 0 || !hasMoreEarlier || !onNeedEarlier) {
      if (nextSkip < hiddenMessageCount) revealHistory(anchor);
      return;
    }
    const request = { anchor, automatic: automatically, controller: new AbortController() };
    earlierPageRequestRef.current = request;
    setLoadingEarlier(true);
    const finish = (loadedCount: number) => {
      if (earlierPageRequestRef.current !== request) return;
      earlierPageRequestRef.current = null;
      setLoadingEarlier(false);
      if (loadedCount > 0 || nextSkip < hiddenMessageCount) revealHistory(request.anchor);
    };
    void onNeedEarlier(remainingTurns, automatically ? 1 : undefined, request.controller.signal).then(finish, () => {
      if (automatically && earlierPageRequestRef.current === request) {
        setAutomaticHistoryPages(AUTOMATIC_HISTORY_PAGE_LIMIT);
      }
      finish(0);
    });
  }, [firstVisibleMessageIndex, hasEarlierHistory, hasMoreEarlier, hiddenMessageCount, messages, onNeedEarlier, pinnedHeadCount, scrollContextKey]);

  // Restore the viewport after prepending a page. Prefer the first existing
  // message as a real DOM anchor because message heights are variable; fall
  // back to the scroll-height delta if that message did not render a node.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const pending = pendingPrependAnchorRef.current;
    if (pending) {
      const element = pending.element?.isConnected
        ? pending.element
        : pending.messageId && findMessageElement(el, pending.messageId);
      if (element) {
        el.scrollTop += element.getBoundingClientRect().top - el.getBoundingClientRect().top - pending.top;
      } else {
        el.scrollTop = pending.scrollTop + el.scrollHeight - pending.scrollHeight;
      }
      lastScrollTopRef.current = el.scrollTop;
      pendingPrependAnchorRef.current = null;
    }
  }, [timelineWindow]);

  // Listen to user scroll events to detect manual scroll-up.
  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const { scrollTop, scrollHeight, clientHeight } = el;
    const movedUp = scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = scrollTop;
    const anchor = earlierPageRequestRef.current?.anchor;
    if (anchor && anchor.scrollTop !== scrollTop) {
      anchor.top += anchor.scrollTop - scrollTop;
      anchor.scrollTop = scrollTop;
    }
    const scrollRange = scrollHeight - clientHeight;
    if (scrollRange <= 1) return;
    if (movedUp && hasEarlierHistory && scrollTop <= Math.min(TOP_LOAD_THRESHOLD_PX, scrollRange / 2)) {
      beginBrowsing();
      loadEarlierMessages();
    } else if (scrollRange - scrollTop <= Math.min(80, scrollRange / 2)) {
      if (userScrolledUpRef.current) markFollowing();
    } else if (movedUp) {
      beginBrowsing();
    }
  }, [beginBrowsing, hasEarlierHistory, loadEarlierMessages, markFollowing]);

  useEffect(() => {
    if (timelineScrollable !== false || !hasEarlierHistory || automaticHistoryPages >= AUTOMATIC_HISTORY_PAGE_LIMIT
      || loadingEarlier || userScrolledUpRef.current) return;
    if (canScrollTimeline() === false) loadEarlierMessages(true);
  }, [automaticHistoryPages, canScrollTimeline, hasEarlierHistory, loadingEarlier, loadEarlierMessages, timelineScrollable]);

  const showEarlierControl = hasEarlierHistory && (timelineScrollable === true || timelineBrowsing
    || (automaticHistoryPages >= AUTOMATIC_HISTORY_PAGE_LIMIT && !loadingEarlier));

  // When switching jobs/sessions, always land at the bottom once so the latest
  // content in that context is visible immediately.
  useLayoutEffect(() => {
    if (prevScrollContextKeyRef.current === scrollContextKey) return;
    prevScrollContextKeyRef.current = scrollContextKey;
    userScrolledUpRef.current = false;
    browsingFingerprintRef.current = null;
    hasPendingNewMessagesRef.current = false;
    pendingPrependAnchorRef.current = null;
    earlierPageRequestRef.current?.controller.abort();
    earlierPageRequestRef.current = null;
    setAutomaticHistoryPages(0);
    setLoadingEarlier(false);
    pendingJumpRef.current = null;
    setOpenToolGroups(new Set());
    setOpenToolCalls(new Set());
    setOpenProcesses(new Set());
    setTimelineWindow({ contextKey: scrollContextKey });
    scrollToBottom();
  }, [scrollContextKey, scrollToBottom]);

  // Scroll to bottom when streaming starts (isLoading becomes true),
  // so users entering a page with an active SSE stream see the latest output.
  // This also resets the scrolled-up flag because a new stream is starting.
  useEffect(() => {
    if (followBottom && !prevIsLoadingRef.current && isLoading) {
      forceFollowAndScrollToBottom();
    }
    prevIsLoadingRef.current = isLoading;
  }, [followBottom, isLoading, forceFollowAndScrollToBottom]);

  // Auto-scroll on message updates, but only if the user hasn't scrolled up.
  useEffect(() => {
    if (followBottom && !userScrolledUpRef.current) {
      scrollToBottom();
    }
  }, [followBottom, scrollToBottom, timelineRows]);

  // `followBottom=false` (Graph viewing a pre-latest session) freezes the
  // timeline: the auto-scroll effect above skips it, and the user may have
  // scrolled around inside it. What's left here is the grant-back
  // transition: the list must return to follow so the latest session's
  // stream can take the scroll position over again.
  useEffect(() => {
    if (!scrollContextKey) return;
    if (followBottom && userScrolledUpRef.current && prevFollowBottomRef.current === false) {
      forceFollowAndScrollToBottom();
    }
    prevFollowBottomRef.current = followBottom;
  }, [followBottom, forceFollowAndScrollToBottom, scrollContextKey]);

  return (
    <div
      className="message-list"
      ref={containerRef}
      data-testid="message-list"
      data-loading={isLoading ? 'true' : 'false'}
      onScroll={handleScroll}
    >
      {showEarlierControl && (
        <div className="message-history-loader" ref={historyControlRef} data-testid="message-history-loader">
          <button type="button" disabled={loadingEarlier} onClick={() => { beginBrowsing(); loadEarlierMessages(); }}>
            {loadingEarlier ? t('chat.loadingEarlierMessages') : t('chat.loadEarlierMessages')}
          </button>
        </div>
      )}
      {!hasTimelineContent ? (
        <div className="empty-state" data-testid="message-list-empty">
          <WelcomeHero
            onSuggestionClick={onSendMessage}
            disabled={isLoading}
          />
        </div>
      ) : (
        <div className="message-list-content" ref={contentRef}>
          {timelineRows.map((row) => {
            if ('replyProvider' in row) {
              const resolved = resolveAIProviderForSession?.(row.replyProvider.sessionId);
              const displayName = resolved?.displayName ?? aiProviderDisplayName;
              return (
                <div className="assistant-reply-provider" key={'provider:' + row.replyProvider.id}>
                  {agent ? (
                    <AgentAvatar name={agent.name} avatarUrl={agent.avatarUrl} color={agent.color} size={22} />
                  ) : (
                    <AIProviderIdentityIcon
                      iconUrl={resolved?.iconUrl ?? aiProviderIconUrl}
                      displayName={displayName}
                      shareInfo={shareInfo}
                      className="assistant-bubble-icon-img"
                    />
                  )}
                  <span>{[
                    agent?.name,
                    displayName || t('chat.assistant'),
                    resolved?.modelId,
                    resolved?.thoughtLevelId,
                  ].filter(Boolean).join(' · ')}</span>
                </div>
              );
            }
            if ('process' in row) {
              const { process, expanded } = row;
              return (
                <ReplyProcessSummary
                  key={'process:' + process.messageIds[0]}
                  process={process}
                  expanded={expanded}
                  onToggle={() => {
                    beginBrowsing();
                    setOpenProcesses((current) => {
                      const next = new Set(current);
                      if (expanded) process.messageIds.forEach((id) => next.delete(id));
                      else next.add(process.messageIds[0]);
                      return next;
                    });
                  }}
                />
              );
            }
            if ('tools' in row) {
              const { tools } = row;
              const first = tools[0];
              const grouped = tools.length > 1;
              const expanded = tools.some((tool) => openToolGroups.has(tool.id));
              const renderCall = (message: ToolMessage) => (
                <MessageItem
                  key={message.id}
                  message={message}
                  jobId={jobId}
                  workdir={workdir}
                  shareToken={shareToken}
                  toolDetails={{
                    expanded: openToolCalls.has(message.id),
                    onToggle: () => {
                      const opening = !openToolCalls.has(message.id);
                      setOpenToolCalls((current) => {
                        const next = new Set(current);
                        if (opening) next.add(message.id);
                        else next.delete(message.id);
                        return next;
                      });
                      if (!grouped) {
                        setOpenToolGroups((current) => {
                          const next = new Set(current);
                          if (opening) next.add(message.id);
                          else next.delete(message.id);
                          return next;
                        });
                      }
                    },
                  }}
                />
              );
              if (!grouped) return renderCall(first);
              return (
                <div className="message-item tool-group chat-activity-item" key={first.id}>
                  <ToolGroupSummary
                    tools={tools}
                    expanded={expanded}
                    onToggle={() => setOpenToolGroups((current) => {
                      const next = new Set(current);
                      if (expanded) tools.forEach((tool) => next.delete(tool.id));
                      else next.add(first.id);
                      return next;
                    })}
                  />
                  {expanded ? (
                    <div className="tool-group-members">{tools.map(renderCall)}</div>
                  ) : tools.map((tool) => <span key={tool.id} hidden data-collapsed-message-id={tool.id} />)}
                </div>
              );
            }
            const { message } = row;
            return (
              <MessageItem key={message.id} message={message} showThinking={row.showThinking} jobId={jobId} workdir={workdir} shareToken={shareToken} />
            );
          })}
          {isLoading && messages.length > 0 && !hasLiveProcess && (
            <div className="loading-indicator" data-testid="message-loading-indicator">
              <div className="loading-dots">
                <span />
                <span />
                <span />
              </div>
              <span>{phase ? t(`chat.replyProcess.${phase}`) : loadingLabel ?? t('chat.thinking')}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
