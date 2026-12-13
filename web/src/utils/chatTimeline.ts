import { MessageRoleEnum, MessageStatusEnum, ToolCallStatusEnum, type AssistantMessage, type Message, type ToolMessage } from '../types';

type ProcessPhase = 'thinking' | 'tool' | 'replying' | 'waiting';

export interface ReplyProcess {
  messageIds: string[];
  thoughts: number;
  tools: number;
  failures: number;
  incomplete: number;
  phase?: ProcessPhase;
  elapsed?: { startedAt: number; finishedAt?: number };
}

export type ChatTimelineRow =
  | { message: Message; showThinking: boolean; showReplyFooter?: boolean; roundElapsed?: ReplyProcess['elapsed'] }
  | { replyProvider: { id: string; sessionId?: string } }
  | { tools: ToolMessage[] }
  | { process: ReplyProcess; expanded: boolean };

function isThought(message: Message): boolean {
  return message.role === MessageRoleEnum.ASSISTANT && !!(message.thinkingContent || message.isThinking);
}

// A fold describes the loaded turn even when the render window lands in its middle.
export function timelineTurnStart(messages: Message[], index: number, lowerBound: number, defaultSessionId?: string): number {
  let sessionId = messages[index]?.sessionId ?? defaultSessionId;
  while (index > lowerBound && messages[index]?.role !== MessageRoleEnum.USER) {
    const earlier = messages[index - 1];
    if (earlier.role !== MessageRoleEnum.SYSTEM) {
      const earlierSessionId = earlier.sessionId ?? defaultSessionId;
      if (sessionId && earlierSessionId && sessionId !== earlierSessionId) break;
      sessionId ??= earlierSessionId;
    }
    index--;
  }
  return index;
}

function appendProcessRows(
  turn: Message[],
  rows: ChatTimelineRow[],
  openProcesses: ReadonlySet<string>,
  mayStartMidTurn: boolean,
  isRunning = false,
  activeRoundStartedAt?: number,
): ReplyProcess {
  const process: ReplyProcess = { messageIds: [], thoughts: 0, tools: 0, failures: 0, incomplete: 0 };
  let firstReply: Message | undefined;
  let lastReply: AssistantMessage | undefined;
  let summary: AssistantMessage | undefined;
  let firstReplyHasStart = false;
  let lastActivityHasEnd = false;
  let startedAt = Infinity;
  let finishedAt = 0;
  for (const message of turn) {
    const thought = isThought(message);
    const hasBody = message.role === MessageRoleEnum.ASSISTANT && !message.isShellOutput && !!message.content.trim();
    let activityEnd: number | undefined;
    if (message.role === MessageRoleEnum.TOOL) {
      process.messageIds.push(message.id);
      process.tools++;
      if (message.toolCallStatus === ToolCallStatusEnum.Processing) process.phase = 'tool';
      if (message.toolCallStatus === ToolCallStatusEnum.Error) process.failures++;
      if (message.toolCallStatus === ToolCallStatusEnum.Placeholder) process.incomplete++;
      activityEnd = message.finishedAt;
    } else if (message.role === MessageRoleEnum.ASSISTANT && !message.isShellOutput) {
      if (message.roundUsage?.id === message.id) {
        summary = message;
        continue;
      }
      if (hasBody) lastReply = message;
      if (thought) {
        process.messageIds.push(message.id);
        process.thoughts++;
      }
      const streaming = message.status === MessageStatusEnum.Started;
      if (streaming) process.phase = message.isThinking ? 'thinking' : 'replying';
      if (!hasBody && !thought && !streaming) continue;
      activityEnd = message.finishedAt || (!hasBody ? message.thinkingFinishedAt : undefined);
    } else {
      continue;
    }

    const activityStart = message.startedAt ?? 0;
    if (!firstReply) {
      firstReply = message;
      firstReplyHasStart = activityStart > 0;
    }
    if (activityStart > 0) startedAt = Math.min(startedAt, activityStart);
    lastActivityHasEnd = activityEnd != null && activityEnd > 0;
    if (lastActivityHasEnd) finishedAt = Math.max(finishedAt, activityEnd ?? 0);
  }

  const belongsToActiveRound = activeRoundStartedAt != null && Number.isFinite(startedAt) && startedAt >= activeRoundStartedAt;
  const live = isRunning && (process.phase !== undefined || belongsToActiveRound);
  process.phase = live ? process.phase ?? 'waiting' : undefined;

  // Use the span across recorded stages so overlapping calls count once.
  // A paged-in tail cannot establish when its execution began.
  if (!mayStartMidTurn && firstReplyHasStart && (live || (lastActivityHasEnd && finishedAt >= startedAt))) {
    process.elapsed = { startedAt, finishedAt: live ? undefined : finishedAt };
  }
  const firstActivity = process.messageIds[0];
  const expanded = process.messageIds.some((id) => openProcesses.has(id));
  const roundElapsed = live && activeRoundStartedAt != null
    ? { startedAt: activeRoundStartedAt }
    : process.elapsed;
  for (const message of turn) {
    if (message === summary && lastReply) continue;
    if (message === firstReply) rows.push({ replyProvider: { id: message.id, sessionId: message.sessionId } });
    if (message.id === firstActivity) rows.push({ process, expanded });
    if (message.role === MessageRoleEnum.TOOL) {
      if (!expanded) continue;
      const previous = rows.at(-1);
      if (previous && 'tools' in previous) previous.tools.push(message);
      else rows.push({ tools: [message] });
    } else {
      if (message.role === MessageRoleEnum.ASSISTANT && !message.content.trim() && !message.roundUsage && !(expanded && message.thinkingContent)) continue;
      const reply = summary && message === lastReply ? { ...lastReply, roundUsage: summary.roundUsage } : message;
      const isLastReply = message === lastReply;
      const showReplyFooter = !lastReply || isLastReply || (message.role === MessageRoleEnum.ASSISTANT && message.isShellOutput === true);
      rows.push({ message: reply, showThinking: expanded, showReplyFooter, roundElapsed: isLastReply ? roundElapsed : undefined });
    }
  }
  return process;
}

export function projectChatTimeline(
  messages: Message[],
  openProcesses: ReadonlySet<string>,
  { defaultSessionId, hasUnloadedEarlier = false, isRunning = false, activeRoundStartedAt }: {
    defaultSessionId?: string;
    hasUnloadedEarlier?: boolean;
    isRunning?: boolean;
    activeRoundStartedAt?: number;
  } = {},
) {
  const rows: ChatTimelineRow[] = [];
  let turn: Message[] = [];
  let turnSessionId: string | undefined;
  let mayStartMidTurn = hasUnloadedEarlier;

  for (const message of messages) {
    const sessionId = message.sessionId ?? defaultSessionId;
    const startsTurn = message.role === MessageRoleEnum.USER;
    const changesSession = message.role !== MessageRoleEnum.SYSTEM && turnSessionId != null && sessionId != null && turnSessionId !== sessionId;
    if (startsTurn || changesSession) {
      appendProcessRows(turn, rows, openProcesses, mayStartMidTurn);
      turn = [];
      turnSessionId = undefined;
      if (!message.roundHeadPinned) mayStartMidTurn = false;
    }
    if (startsTurn) {
      rows.push({ message, showThinking: false });
    } else {
      turn.push(message);
    }
    if (message.role !== MessageRoleEnum.SYSTEM) turnSessionId = sessionId ?? turnSessionId;
  }
  const { phase, messageIds } = appendProcessRows(turn, rows, openProcesses, mayStartMidTurn, isRunning, activeRoundStartedAt);
  return { rows, phase, hasLiveProcess: phase !== undefined && messageIds.length > 0 };
}
