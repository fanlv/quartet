import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useCallback, useState, type UIEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Message, MessageRoleEnum, ToolCallStatusEnum, type ToolMessage } from '../types';
import { toolActivityKind, toolActivityName, toolActivityTarget, type ToolActivityKind } from '../utils/chatToolActivity';
import { projectChatTimeline, timelineTurnStart, type ReplyProcess } from '../utils/chatTimeline';
import { MessageItem } from './MessageItem';
import { ChatActivityIcon } from './ComposerIcons';
import { WelcomeHero } from './WelcomeHero';
import './MessageList.css';

interface MessageListProps {
  messages: Message[];
  isLoading: boolean;
  /** Label for the loading indicator; falls back to "AI 正在思考..." when absent. */
  loadingLabel?: string;
  onSendMessage?: (message: string, imageUrls?: string[]) => void;
  aiProviderIconUrl?: string;
  aiProviderDisplayName?: string;
  resolveAIProviderForSession?: (sessionId?: string) => { iconUrl?: string; displayName?: string };
  jobId?: string;
  workdir?: string;
  shareToken?: string;
  followBottom?: boolean;
  timelineSessionId?: string;
  scrollContextKey?: string;
  hasMoreEarlier?: boolean;
  onNeedEarlier?: () => Promise<number>;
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
  /** Leave browsing mode; scrolls to the bottom only if already near it. */
  resumeFollowing: () => void;
  /**
   * Leave browsing mode AND scroll to the bottom unconditionally — the
   * explicit "take me to the newest content" gesture (send, floating button).
   */
  forceFollowAndScrollToBottom: () => void;
  jumpToMessage: (messageId: string, thinking?: boolean) => void;
}

const INITIAL_MESSAGE_COUNT = 80;
const EARLIER_PAGE_SIZE = 80;
const TOP_LOAD_THRESHOLD_PX = 48;

interface TimelineWindowState {
  contextKey?: string;
  messageCount: number;
}

interface PrependAnchor {
  element: HTMLElement | null;
  messageId?: string;
  top: number;
  scrollHeight: number;
  scrollTop: number;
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
  ].filter(Boolean).join(' · ');

  return (
    <div className="message-item reply-process">
      <button
        type="button"
        className="chat-activity-row reply-process-header"
        aria-expanded={expanded}
        data-testid="reply-process-header"
        data-timeline-anchor={expanded ? undefined : process.messageIds[0]}
        onClick={onToggle}
      >
        <ChatActivityIcon kind={process.phase ? 'running' : 'tool'} className={process.phase ? 'chat-activity-icon activity-running-icon' : 'chat-activity-icon'} />
        <span>{t(process.phase ? 'chat.replyProcess.' + process.phase : 'chat.replyProcess.title')}</span>
        <span className="reply-process-counts">{counts}</span>
        {process.failures > 0 && <span className="tool-group-error">{t('chat.toolActivity.failedCount', { count: process.failures })}</span>}
        {process.incomplete > 0 && <span>{t('chat.toolActivity.incompleteCount', { count: process.incomplete })}</span>}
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
      {failed > 0 && <span className="tool-group-error">{t('chat.toolActivity.failedCount', { count: failed })}</span>}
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
  jobId,
  workdir,
  shareToken,
  followBottom = true,
  timelineSessionId,
  scrollContextKey,
  hasMoreEarlier = false,
  onNeedEarlier,
  controlsRef,
  onTimelineViewChange,
}: MessageListProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const prevIsLoadingRef = useRef(isLoading);
  const prevFollowBottomRef = useRef(followBottom);
  const prevScrollContextKeyRef = useRef<string | undefined>(undefined);
  // Track whether the user has intentionally scrolled away from the bottom.
  // When true, we stop auto-scrolling so the user can read history in peace.
  const userScrolledUpRef = useRef(false);
  const browsingMessageCountRef = useRef<number | null>(null);
  const pendingPrependAnchorRef = useRef<PrependAnchor | null>(null);
  const scrollToBottomAfterWindowChangeRef = useRef(false);
  // Latest-bubble fingerprint taken the moment browsing started; any drift
  // means new content arrived while the user was reading history.
  const browsingFingerprintRef = useRef<string | null>(null);
  const hasPendingNewMessagesRef = useRef(false);
  // Re-render trigger for the floating-button state; the scroll positions
  // themselves live in refs so scrolling never re-renders the timeline.
  const [, setScrollUiVersion] = useState(0);
  const [timelineWindow, setTimelineWindow] = useState<TimelineWindowState>({
    contextKey: scrollContextKey,
    messageCount: INITIAL_MESSAGE_COUNT,
  });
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

  // A context switch always renders the bounded initial window immediately,
  // even before the layout effect below synchronizes the state object.
  const visibleMessageCount = timelineWindow.contextKey === scrollContextKey
    ? timelineWindow.messageCount
    : INITIAL_MESSAGE_COUNT;
  // While the user reads history, live messages appended at the bottom must
  // not consume the window quota and evict the message currently at the top.
  const appendedWhileBrowsing = browsingMessageCountRef.current == null
    ? 0
    : Math.max(0, messages.length - browsingMessageCountRef.current);
  const effectiveMessageCount = visibleMessageCount + appendedWhileBrowsing;
  // A pinned round head stands for a message that lives ABOVE the loaded
  // window, and pinning exists precisely so the user can still see the message
  // that started the round. It sits at the very front, which is exactly what a
  // tail-anchored window drops first, so keep it out of the quota and always
  // render it. It is not "hidden earlier history" either — the counter below
  // drives the load-earlier affordance and must ignore it.
  let pinnedHeadCount = 0;
  while (pinnedHeadCount < messages.length && messages[pinnedHeadCount].roundHeadPinned === true) pinnedHeadCount++;
  const firstVisibleMessageIndex = timelineTurnStart(
    messages, Math.max(pinnedHeadCount, messages.length - effectiveMessageCount), pinnedHeadCount, timelineSessionId,
  );
  const hiddenMessageCount = firstVisibleMessageIndex - pinnedHeadCount;
  const { rows: timelineRows, hasLiveProcess } = useMemo(() => projectChatTimeline([
    ...messages.slice(0, pinnedHeadCount),
    ...messages.slice(firstVisibleMessageIndex),
  ], openProcesses, timelineSessionId), [firstVisibleMessageIndex, messages, openProcesses, pinnedHeadCount, timelineSessionId]);

  const scrollToBottom = useCallback(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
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
    browsingMessageCountRef.current = null;
    browsingFingerprintRef.current = null;
    hasPendingNewMessagesRef.current = false;
    setScrollUiVersion((v) => v + 1);
  }, []);

  const beginBrowsing = useCallback(() => {
    if (userScrolledUpRef.current) return;
    userScrolledUpRef.current = true;
    browsingMessageCountRef.current = messages.length;
    browsingFingerprintRef.current = latestFingerprint();
    hasPendingNewMessagesRef.current = false;
    setScrollUiVersion((v) => v + 1);
  }, [latestFingerprint, messages.length]);

  const resumeFollowing = useCallback(() => {
    markFollowing();
    pendingPrependAnchorRef.current = null;

    if (visibleMessageCount === INITIAL_MESSAGE_COUNT) {
      scrollToBottom();
      return;
    }

    scrollToBottomAfterWindowChangeRef.current = true;
    setTimelineWindow({
      contextKey: scrollContextKey,
      messageCount: INITIAL_MESSAGE_COUNT,
    });
  }, [markFollowing, scrollContextKey, scrollToBottom, visibleMessageCount]);

  const forceFollowAndScrollToBottom = useCallback(() => {
    resumeFollowing();
    scrollToBottom();
  }, [resumeFollowing, scrollToBottom]);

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
      setTimelineWindow({ contextKey: scrollContextKey, messageCount: messages.length - index });
    }
  }, [firstVisibleMessageIndex, flashMessage, messages, scrollContextKey]);

  useLayoutEffect(() => {
    if (!pendingJumpRef.current || !containerRef.current) return;
    const target = findJumpTarget(containerRef.current, pendingJumpRef.current);
    pendingJumpRef.current = null;
    if (target) flashMessage(target);
  });

  // Synchronous command API for the send gesture and the floating button.
  useImperativeHandle(controlsRef, () => ({
    resumeFollowing,
    forceFollowAndScrollToBottom,
    jumpToMessage,
  }), [resumeFollowing, forceFollowAndScrollToBottom, jumpToMessage]);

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

  // Every prepend must widen the render window by what it added, otherwise the
  // new page lands in the hidden region — which sits at the TOP of the list, so
  // it silently un-renders whatever the user was reading up there.
  const growWindowBy = useCallback((loadedCount: number) => {
    if (loadedCount <= 0) return;
    setTimelineWindow((current) => ({
      contextKey: scrollContextKey,
      messageCount: (current.contextKey === scrollContextKey
        ? current.messageCount
        : INITIAL_MESSAGE_COUNT) + loadedCount,
    }));
  }, [scrollContextKey]);

  // The message one page below the top of what is loaded. Reaching it means the
  // user has scrolled into the topmost loaded page and the next one should be
  // fetched NOW — waiting until they hit the very top makes them stall there on
  // every page. Null when less than a page is loaded above the newest one:
  // there is nothing to measure against, so any upward scroll is the signal.
  const earlierBufferSentinelId = messages.length - pinnedHeadCount > EARLIER_PAGE_SIZE
    ? messages[pinnedHeadCount + EARLIER_PAGE_SIZE].id
    : null;
  const hasScrolledIntoTopLoadedPage = useCallback((el: HTMLElement) => {
    if (!earlierBufferSentinelId) return true;
    const sentinel = findMessageElement(el, earlierBufferSentinelId);
    if (!sentinel) return false;
    return sentinel.getBoundingClientRect().top <= el.getBoundingClientRect().bottom;
  }, [earlierBufferSentinelId]);

  const loadEarlierMessages = useCallback(() => {
    const el = containerRef.current;
    if (!el || pendingPrependAnchorRef.current) return;
    if (hiddenMessageCount === 0) {
      if (hasMoreEarlier && onNeedEarlier) {
        const anchor = firstMessageElement(el);
        pendingPrependAnchorRef.current = {
          element: anchor,
          messageId: anchor?.dataset.messageId ?? anchor?.dataset.timelineAnchor,
          top: anchor?.getBoundingClientRect().top ?? 0,
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
        };
        void onNeedEarlier().then((loadedCount) => {
          if (loadedCount <= 0) {
            pendingPrependAnchorRef.current = null;
            return;
          }
          if (browsingMessageCountRef.current != null) {
            browsingMessageCountRef.current += loadedCount;
          }
          growWindowBy(loadedCount);
        }).catch(() => {
          pendingPrependAnchorRef.current = null;
        });
      }
      return;
    }

    const anchor = firstMessageElement(el);
    const willConsumeAllBufferedMessages = visibleMessageCount + EARLIER_PAGE_SIZE >= messages.length;
    pendingPrependAnchorRef.current = {
      element: anchor,
      messageId: anchor?.dataset.messageId ?? anchor?.dataset.timelineAnchor,
      top: anchor?.getBoundingClientRect().top ?? 0,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
    };
    setTimelineWindow({
      contextKey: scrollContextKey,
      messageCount: Math.min(messages.length, visibleMessageCount + EARLIER_PAGE_SIZE),
    });
    if (willConsumeAllBufferedMessages && hasMoreEarlier && onNeedEarlier) {
      void onNeedEarlier().then((loadedCount) => {
        if (browsingMessageCountRef.current != null) {
          browsingMessageCountRef.current += loadedCount;
        }
        // Grow the window by what was prepended, exactly like the other fetch
        // path. Without this the whole new page lands in the hidden region —
        // and that region is at the TOP of the list, so content the user was
        // already looking at (the round head standing in for a message above
        // the window) silently drops out of the render.
        growWindowBy(loadedCount);
      }).catch(() => {});
    }
  }, [growWindowBy, hasMoreEarlier, hiddenMessageCount, messages.length, onNeedEarlier, scrollContextKey, visibleMessageCount]);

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
        el.scrollTop += element.getBoundingClientRect().top - pending.top;
      } else {
        el.scrollTop = pending.scrollTop + el.scrollHeight - pending.scrollHeight;
      }
      pendingPrependAnchorRef.current = null;
    }

    if (scrollToBottomAfterWindowChangeRef.current) {
      scrollToBottomAfterWindowChangeRef.current = false;
      scrollToBottom();
    }
  }, [timelineWindow, scrollToBottom]);

  // Listen to user scroll events to detect manual scroll-up.
  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const { scrollTop, scrollHeight, clientHeight } = el;
    const nearBottom = scrollHeight - scrollTop - clientHeight < 80;
    const nearTop = scrollTop <= TOP_LOAD_THRESHOLD_PX;

    // Bottom is checked first on purpose: on a list only slightly taller than
    // the viewport both ends are "near", and treating that as browsing latches
    // userScrolledUp for good — follow-the-bottom then stays off and every new
    // message (including the one the user just sent) lands below the fold.
    if (nearBottom) {
      if (userScrolledUpRef.current) markFollowing();
      return;
    }

    // Latch browsing even when followBottom is false (Graph viewing a
    // pre-latest session): that timeline is frozen, but the user scrolling
    // away from its bottom still deserves the "回到底部" affordance. The
    // flag is harmless there — auto-scroll is gated on followBottom anyway —
    // and the grant-back effect below clears it when the license returns.
    beginBrowsing();
    if ((nearTop || hasScrolledIntoTopLoadedPage(el)) && (hiddenMessageCount > 0 || hasMoreEarlier)) {
      loadEarlierMessages();
    }
  }, [beginBrowsing, hasMoreEarlier, hasScrolledIntoTopLoadedPage, hiddenMessageCount, loadEarlierMessages, markFollowing]);

  // Prime the conversation to two pages. The first paint deliberately renders
  // one page only, but a single page leaves nothing above the viewport to
  // measure against, so "fetch the next page before the user reaches the top"
  // cannot work on the first scroll up. Runs once per conversation, after the
  // first paint, and consumes the page the hook already prefetched — so it adds
  // no request, only makes the buffer visible.
  const primedContextRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (primedContextRef.current === scrollContextKey || messages.length === 0) return;
    primedContextRef.current = scrollContextKey;
    if (hasMoreEarlier || hiddenMessageCount > 0) loadEarlierMessages();
  }, [hasMoreEarlier, hiddenMessageCount, loadEarlierMessages, messages.length, scrollContextKey]);

  // When switching jobs/sessions, always land at the bottom once so the latest
  // content in that context is visible immediately.
  useLayoutEffect(() => {
    if (prevScrollContextKeyRef.current === scrollContextKey) return;
    prevScrollContextKeyRef.current = scrollContextKey;
    userScrolledUpRef.current = false;
    browsingMessageCountRef.current = null;
    browsingFingerprintRef.current = null;
    hasPendingNewMessagesRef.current = false;
    pendingPrependAnchorRef.current = null;
    scrollToBottomAfterWindowChangeRef.current = false;
    pendingJumpRef.current = null;
    setOpenToolGroups(new Set());
    setOpenToolCalls(new Set());
    setOpenProcesses(new Set());
    setTimelineWindow({
      contextKey: scrollContextKey,
      messageCount: INITIAL_MESSAGE_COUNT,
    });
    scrollToBottom();
  }, [scrollContextKey, scrollToBottom]);

  // Scroll to bottom when streaming starts (isLoading becomes true),
  // so users entering a page with an active SSE stream see the latest output.
  // This also resets the scrolled-up flag because a new stream is starting.
  useEffect(() => {
    if (followBottom && !prevIsLoadingRef.current && isLoading) {
      resumeFollowing();
    }
    prevIsLoadingRef.current = isLoading;
  }, [followBottom, isLoading, resumeFollowing]);

  // Auto-scroll on message updates, but only if the user hasn't scrolled up.
  useEffect(() => {
    if (followBottom && !userScrolledUpRef.current) {
      scrollToBottom();
    }
  }, [followBottom, messages, scrollToBottom]);

  // `followBottom=false` (Graph viewing a pre-latest session) freezes the
  // timeline: the auto-scroll effect above skips it, and the user may have
  // scrolled around inside it. What's left here is the grant-back
  // transition: the list must return to follow so the latest session's
  // stream can take the scroll position over again.
  useEffect(() => {
    if (!scrollContextKey) return;
    if (followBottom && userScrolledUpRef.current && prevFollowBottomRef.current === false) {
      resumeFollowing();
    }
    prevFollowBottomRef.current = followBottom;
  }, [followBottom, resumeFollowing, scrollContextKey]);

  return (
    <div
      className="message-list"
      ref={containerRef}
      data-testid="message-list"
      data-loading={isLoading ? 'true' : 'false'}
      onScroll={handleScroll}
    >
      {messages.length === 0 ? (
        <div className="empty-state" data-testid="message-list-empty">
          <WelcomeHero
            onSuggestionClick={onSendMessage}
            disabled={isLoading}
          />
        </div>
      ) : (
        <>
          {(hiddenMessageCount > 0 || hasMoreEarlier) && (
            <div
              className="message-history-loader"
              data-testid="message-history-loader"
            >
              <button type="button" onClick={() => { beginBrowsing(); loadEarlierMessages(); }}>{t('chat.loadEarlierMessages')}</button>
            </div>
          )}
          {timelineRows.map((row) => {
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
                <div className="message-item tool-group" key={first.id}>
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
            // Resolve AI Provider icon per message from session metadata; fall back to global props
            const resolved = resolveAIProviderForSession?.(message.sessionId);
            const msgIconUrl = resolved?.iconUrl ?? aiProviderIconUrl;
            const msgDisplayName = resolved?.displayName ?? aiProviderDisplayName;
            return (
              <MessageItem key={message.id} message={message} showThinking={row.showThinking} aiProviderIconUrl={msgIconUrl} aiProviderDisplayName={msgDisplayName} jobId={jobId} workdir={workdir} shareToken={shareToken} />
            );
          })}
          {isLoading && messages.length > 0 && !hasLiveProcess && (
            <div className="loading-indicator" data-testid="message-loading-indicator">
              <div className="loading-dots">
                <span />
                <span />
                <span />
              </div>
              <span>{loadingLabel ?? 'AI 正在思考...'}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
