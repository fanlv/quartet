import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import type { GroupMessage } from '../components/GroupChatReply';
import type { RunningChatSession } from '../components/RunningChatSessions';
import { MessageRoleEnum } from '../types';

export interface GroupChatPage {
  messages: GroupMessage[];
  nextCursor: string;
  revision: string;
  unchanged?: boolean;
  runningSessions?: RunningChatSession[];
  serverTime?: number;
}

type ReadPage = (options: {
  before?: string; revision?: string; runningJobId?: string; signal: AbortSignal;
}) => Promise<GroupChatPage>;
type History = { live: GroupChatPage[]; browsing?: GroupChatPage[]; locatedReply?: GroupMessage };
type WindowStart = { id: string; earlierRows: number };

const PAGE_ROWS = 80;
const MAX_PAGES_AT_EDGE = 3;
const INITIAL_EDGES = { top: false, bottom: true, scrollable: undefined as boolean | undefined };

export const groupChatRowID = (row: GroupMessage) => `group-${row.jobId}:${row.sessionId}:${row.id}`;

function replaceHead(pages: GroupChatPage[], head: GroupChatPage): GroupChatPage[] {
  const [previous, firstOlder, ...rest] = pages;
  if (!previous || !head.nextCursor) return [head];
  if (head.nextCursor === previous.nextCursor) return [head, ...pages.slice(1)];

  const jobs = new Set(head.messages.map(row => row.jobId));
  const overflow = previous.messages.filter(row => !jobs.has(row.jobId));
  // Without an overlapping job we cannot establish continuity across the new cursor.
  if (previous.messages.length > 0 && overflow.length === previous.messages.length) return [head];
  const overflowJobs = new Set(overflow.map(row => row.jobId));
  return [head, {
    messages: [...overflow, ...(firstOlder?.messages.filter(row => !overflowJobs.has(row.jobId)) ?? [])],
    nextCursor: firstOlder?.nextCursor ?? previous.nextCursor,
    revision: firstOlder?.revision ?? previous.revision,
  }, ...rest];
}

function projectRows(pages: GroupChatPage[], locatedReply?: GroupMessage) {
  const messages = new Map<string, GroupMessage>();
  const seenJobs = new Set<string>();
  for (const page of pages) {
    // A page contains the complete snapshot of each included job. Prefer it as a whole
    // so a stale queue entry cannot reappear after the same job gets a session ID.
    for (const row of page.messages) {
      if (!seenJobs.has(row.jobId)) messages.set(groupChatRowID(row), row);
    }
    for (const row of page.messages) seenJobs.add(row.jobId);
  }
  if (locatedReply) messages.set(groupChatRowID(locatedReply), locatedReply);
  return [...messages.values()].sort((a, b) => a.timestamp - b.timestamp ||
    Number(a.role === MessageRoleEnum.ASSISTANT) - Number(b.role === MessageRoleEnum.ASSISTANT) ||
    a.id.localeCompare(b.id) || groupChatRowID(a).localeCompare(groupChatRowID(b)));
}

function reconcileActiveRows(rows: GroupMessage[], head: GroupChatPage) {
  const currentRows = new Map(head.messages.map(row => [groupChatRowID(row), row]));
  const jobs = new Set(head.messages.map(row => row.jobId));
  const running = new Map(head.runningSessions?.map(session => [session.jobId, session]));
  return rows.map(row => {
    if (row.state !== 'streaming' && row.state !== 'processing') return row;
    const current = currentRows.get(groupChatRowID(row));
    if (current) {
      return current.state === row.state ? row
        : { ...row, state: current.state, finishedAt: current.finishedAt, error: current.error };
    }
    if (row.state === 'processing') {
      // Queue processing can begin before the session appears in the running list.
      if (!jobs.has(row.jobId)) return row;
    } else {
      const session = running.get(row.jobId);
      if (session?.sessionId === row.sessionId && session.startedAt <= (row.startedAt ?? row.timestamp)) return row;
    }
    return { ...row, state: undefined };
  });
}

function messagesChanged(previous: GroupChatPage | undefined, latest: GroupChatPage | undefined) {
  if (previous === latest || !latest) return false;
  if (!previous || latest.messages.length !== previous.messages.length) return true;
  return latest.messages.some((row, index) => {
    const old = previous.messages[index];
    const activity = row.activity?.at(-1);
    const oldActivity = old.activity?.at(-1);
    return groupChatRowID(row) !== groupChatRowID(old) || row.content !== old.content ||
      row.state !== old.state || row.finishedAt !== old.finishedAt || row.replying !== old.replying ||
      row.activity?.length !== old.activity?.length || activity?.content !== oldActivity?.content ||
      activity?.toolCallStatus !== oldActivity?.toolCallStatus || activity?.inProgress !== oldActivity?.inProgress;
  });
}

function scrollEdges(node: HTMLElement) {
  const range = Math.max(0, node.scrollHeight - node.clientHeight);
  return {
    top: node.scrollTop <= 1,
    bottom: range - node.scrollTop <= Math.min(16, range / 2) + 1,
    scrollable: range > 1,
  };
}

function viewportAnchor(node: HTMLElement, content: HTMLElement | null) {
  const viewportTop = node.getBoundingClientRect().top;
  for (const child of content?.children ?? []) {
    const bounds = child.getBoundingClientRect();
    if (bounds.bottom > viewportTop) return { element: child, top: bounds.top - viewportTop };
  }
}

export function useGroupChatTimeline(active: boolean, canRead: boolean, readPage: ReadPage) {
  const [history, setHistory] = useState<History>({ live: [] });
  const [windowStart, setWindowStart] = useState<WindowStart>();
  const [followingRowCount, setFollowingRowCount] = useState(PAGE_ROWS);
  const [edges, setEdges] = useState(INITIAL_EDGES);
  const [pagesAtEdge, setPagesAtEdge] = useState(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [earlierFailure, setEarlierFailure] = useState<{ cursor: string; error: string }>();
  const [loadError, setLoadError] = useState('');
  const timeline = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const reading = useRef(false);
  const scrollTop = useRef(0);
  const edgeSnapshot = useRef(INITIAL_EDGES);
  const pendingAnchor = useRef<ReturnType<typeof viewportAnchor>>(undefined);
  const pendingJump = useRef<string>(undefined);
  const connection = useRef<AbortController>(null);
  const earlierRequest = useRef<AbortController>(null);
  const revision = useRef<string>(undefined);
  const refreshGeneration = useRef(0);
  const locateGeneration = useRef(0);
  const serverClock = useRef<{ serverTime: number; receivedAt: number }>(undefined);

  const pages = history.browsing ?? history.live;
  const displayedPages = useRef(pages);
  const livePages = useRef(history.live);
  useLayoutEffect(() => {
    displayedPages.current = pages;
    livePages.current = history.live;
  }, [history.live, pages]);
  const head = history.live[0];
  const nextCursor = pages.at(-1)?.nextCursor || '';
  const rows = useMemo(() => projectRows(pages, history.locatedReply), [pages, history.locatedReply]);
  const hidden = useMemo(() => {
    const index = windowStart ? rows.findIndex(row => groupChatRowID(row) === windowStart.id) : -1;
    return index >= 0
      ? Math.max(0, index - (windowStart?.earlierRows ?? 0))
      : Math.max(0, rows.length - followingRowCount);
  }, [followingRowCount, rows, windowStart]);
  const visibleRows = useMemo(() => {
    const visible = rows.slice(hidden);
    // Keep the reading window fixed while syncing execution state from the latest page.
    return head && (pages.length > 1 || pages[0] !== head || history.locatedReply)
      ? reconcileActiveRows(visible, head) : visible;
  }, [rows, hidden, head, pages, history.locatedReply]);
  const browsingHead = history.browsing?.[0];
  const hasPendingUpdates = useMemo(() => !!browsingHead && messagesChanged(browsingHead, head), [browsingHead, head]);
  const getServerNow = useCallback(() => {
    const anchor = serverClock.current;
    return anchor ? anchor.serverTime + performance.now() - anchor.receivedAt : Date.now();
  }, []);

  const cancelEarlier = useCallback(() => {
    earlierRequest.current?.abort();
    earlierRequest.current = null;
    pendingAnchor.current = undefined;
    setLoadingEarlier(false);
  }, []);

  useLayoutEffect(() => {
    if (!canRead) {
      setHistory({ live: [] });
      setWindowStart(undefined);
      setFollowingRowCount(PAGE_ROWS);
      setPagesAtEdge(0);
      setEarlierFailure(undefined);
      setLoadError('');
      serverClock.current = undefined;
      revision.current = undefined;
      reading.current = false;
      scrollTop.current = 0;
      return;
    }
    if (!active) return;
    const controller = new AbortController();
    connection.current = controller;
    const node = timeline.current;
    if (node && reading.current) node.scrollTop = scrollTop.current;
    return () => {
      controller.abort();
      connection.current = null;
      cancelEarlier();
      pendingJump.current = undefined;
    };
  }, [active, canRead, cancelEarlier]);

  const refresh = useCallback(async () => {
    const signal = connection.current?.signal;
    if (!signal) return;
    const generation = ++refreshGeneration.current;
    try {
      const page = await readPage({ revision: revision.current, signal });
      if (signal.aborted || generation !== refreshGeneration.current) return;
      if (page.serverTime) serverClock.current = { serverTime: page.serverTime, receivedAt: performance.now() };
      setLoadError('');
      if (page.unchanged) return;
      revision.current = page.revision;
      setHistory(previous => ({ ...previous, live: replaceHead(previous.live, page) }));
    } catch (error) {
      if (!signal.aborted && generation === refreshGeneration.current) setLoadError(String(error));
    }
  }, [readPage]);

  useEffect(() => {
    if (!active || !canRead) return;
    let cancelled = false;
    let timer = 0;
    async function tick() {
      if (!document.hidden) await refresh();
      if (!cancelled) timer = window.setTimeout(tick, document.hidden ? 2500 : 1200);
    }
    void tick();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [active, canRead, refresh]);

  const measure = useCallback((node: HTMLElement, next = scrollEdges(node)) => {
    if (!node.clientHeight) return;
    const previous = edgeSnapshot.current;
    if (previous.top && !next.top) setPagesAtEdge(0);
    if (next.top === previous.top && next.bottom === previous.bottom && next.scrollable === previous.scrollable) return;
    edgeSnapshot.current = next;
    setEdges(next);
  }, []);

  const follow = useCallback(() => {
    cancelEarlier();
    locateGeneration.current++;
    pendingJump.current = undefined;
    if (reading.current) {
      setFollowingRowCount(Math.max(PAGE_ROWS, visibleRows.length));
      setWindowStart(undefined);
    }
    reading.current = false;
    setHistory(previous => previous.browsing ? { live: previous.live } : previous);
    const node = timeline.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    scrollTop.current = node.scrollTop;
    measure(node);
  }, [cancelEarlier, measure, visibleRows.length]);

  const beginBrowsing = useCallback(() => {
    const node = timeline.current;
    if (reading.current || !connection.current || !node || !scrollEdges(node).scrollable) return;
    cancelEarlier();
    reading.current = true;
    const snapshot = displayedPages.current;
    setHistory(previous => ({ ...previous, browsing: snapshot }));
  }, [cancelEarlier]);

  const centerRow = useCallback((node: HTMLElement, row: HTMLElement) => {
    const bounds = row.getBoundingClientRect();
    node.scrollTop += bounds.top - node.getBoundingClientRect().top - Math.max(0, (node.clientHeight - bounds.height) / 2);
    row.focus({ preventScroll: true });
    scrollTop.current = node.scrollTop;
    measure(node);
  }, [measure]);

  useLayoutEffect(() => {
    const node = timeline.current;
    if (!active || !node) return;
    const anchor = pendingAnchor.current;
    pendingAnchor.current = undefined;
    const jumpID = pendingJump.current;
    pendingJump.current = undefined;
    const jump = jumpID && document.getElementById(jumpID);
    if (jump) {
      centerRow(node, jump);
    } else if (anchor?.element.isConnected) {
      node.scrollTop += anchor.element.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.top;
    } else if (!reading.current) {
      node.scrollTop = node.scrollHeight;
    }
    scrollTop.current = node.scrollTop;
    measure(node);
  }, [active, centerRow, history.browsing, measure, visibleRows, windowStart]);

  useLayoutEffect(() => {
    const node = timeline.current;
    const rowsNode = content.current;
    if (!active || !node || !rowsNode || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!reading.current) {
        node.scrollTop = node.scrollHeight;
        scrollTop.current = node.scrollTop;
      }
      measure(node);
    });
    observer.observe(node);
    observer.observe(rowsNode);
    return () => observer.disconnect();
  }, [active, measure]);

  const onScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget;
    const delta = node.scrollTop - scrollTop.current;
    scrollTop.current = node.scrollTop;
    const next = scrollEdges(node);
    if (delta > 0 && next.bottom && reading.current) {
      follow();
      return;
    }
    if (delta < 0 && !next.bottom) beginBrowsing();
    measure(node, next);
  }, [beginBrowsing, follow, measure]);

  const jumpToRow = useCallback((row: GroupMessage, snapshot?: GroupChatPage[], locatedReply?: GroupMessage) => {
    cancelEarlier();
    const id = groupChatRowID(row);
    if (snapshot) {
      reading.current = true;
      pendingJump.current = id;
      setHistory(previous => ({ ...previous, browsing: snapshot, locatedReply }));
      setWindowStart({ id, earlierRows: PAGE_ROWS - 1 });
      return;
    }
    beginBrowsing();
    const element = document.getElementById(id);
    const node = timeline.current;
    if (node && element) {
      centerRow(node, element);
    } else {
      pendingJump.current = id;
      setWindowStart({ id, earlierRows: 0 });
    }
  }, [beginBrowsing, cancelEarlier, centerRow]);

  const jumpToRunningReply = useCallback(async (session: RunningChatSession) => {
    const signal = connection.current?.signal;
    if (!signal) return;
    const generation = ++locateGeneration.current;
    const matches = (row: GroupMessage) => row.jobId === session.jobId && row.sessionId === session.sessionId
      && row.role === MessageRoleEnum.ASSISTANT && row.state === 'streaming';
    const liveReply = () => livePages.current.find(page => page.messages.some(row => row.jobId === session.jobId))
      ?.messages.find(matches);
    try {
      const row = liveReply();
      if (row) {
        jumpToRow(row, livePages.current);
        return true;
      }
      const page = await readPage({ runningJobId: session.jobId, signal });
      if (signal.aborted || generation !== locateGeneration.current) return;
      const latest = liveReply();
      const located = latest ? undefined : page.messages.find(matches);
      const target = latest ?? located;
      if (!target) return false;
      jumpToRow(target, livePages.current, located);
      return true;
    } catch (error) {
      if (!signal.aborted && generation === locateGeneration.current) throw error;
    }
  }, [jumpToRow, readPage]);

  const loadEarlier = useCallback(async (manual = false) => {
    const node = timeline.current;
    if (!connection.current || !node || earlierRequest.current || pendingAnchor.current) return;
    const edge = scrollEdges(node);
    if (!manual && (!edge.top || (edge.scrollable && !reading.current) ||
      pagesAtEdge >= MAX_PAGES_AT_EDGE || earlierFailure?.cursor === nextCursor)) return;
    if (!nextCursor && !hidden) return;
    if (manual) beginBrowsing();
    else setPagesAtEdge(count => count + 1);
    if (hidden) {
      if (reading.current) {
        pendingAnchor.current = viewportAnchor(node, content.current);
        setWindowStart({ id: groupChatRowID(rows[Math.max(0, hidden - PAGE_ROWS)]), earlierRows: 0 });
      } else {
        setFollowingRowCount(count => count + PAGE_ROWS);
      }
      return;
    }

    const controller = new AbortController();
    earlierRequest.current = controller;
    setLoadingEarlier(true);
    setEarlierFailure(undefined);
    try {
      const page = await readPage({ before: nextCursor, signal: controller.signal });
      if (earlierRequest.current !== controller || displayedPages.current.at(-1)?.nextCursor !== nextCursor) return;
      if (page.nextCursor === nextCursor) {
        throw new Error(`GET /api/v1/job/group-chat?before=${encodeURIComponent(nextCursor)} — nextCursor: ${page.nextCursor}`);
      }
      // Capture the current viewport: the user may have kept scrolling while the page loaded.
      if (reading.current && page.messages.length) pendingAnchor.current = viewportAnchor(node, content.current);
      const first = rows[0];
      if (reading.current && first) setWindowStart({ id: groupChatRowID(first), earlierRows: PAGE_ROWS });
      setHistory(previous => {
        const append = (existing: GroupChatPage[]) =>
          existing.at(-1)?.nextCursor === nextCursor ? [...existing, page] : existing;
        return { ...previous, live: append(previous.live), browsing: previous.browsing && append(previous.browsing) };
      });
    } catch (error) {
      if (earlierRequest.current === controller && displayedPages.current.at(-1)?.nextCursor === nextCursor) {
        setEarlierFailure({ cursor: nextCursor, error: String(error) });
      }
    } finally {
      if (earlierRequest.current === controller) {
        earlierRequest.current = null;
        setLoadingEarlier(false);
      }
    }
  }, [beginBrowsing, earlierFailure, hidden, nextCursor, pagesAtEdge, readPage, rows]);

  const hasEarlier = hidden > 0 || !!nextCursor;
  const mayLoadAtEdge = edges.top && (edges.scrollable === false || !!history.browsing);
  const showEarlierButton = hasEarlier && mayLoadAtEdge &&
    (pagesAtEdge >= MAX_PAGES_AT_EDGE || (!!earlierFailure && earlierFailure.cursor === nextCursor));
  useEffect(() => {
    if (active && hasEarlier && mayLoadAtEdge && !loadingEarlier && !showEarlierButton) {
      void loadEarlier();
    }
  }, [active, hasEarlier, loadEarlier, loadingEarlier, mayLoadAtEdge, showEarlierButton]);

  return {
    timeline, content, rows, visibleRows, head, hasEarlier, loadError, earlierFailure, loadingEarlier, showEarlierButton,
    showBackToBottom: !!history.browsing && (!edges.bottom || hasPendingUpdates || !!history.locatedReply), hasPendingUpdates,
    getServerNow, refresh, onScroll, follow, beginBrowsing, jumpToRow, jumpToRunningReply, loadEarlier,
  };
}
