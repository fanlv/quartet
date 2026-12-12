import { MessageRoleEnum, MessageStatusEnum, ToolCallStatusEnum, type Message, type ToolMessage } from '../types';

type ProcessPhase = 'thinking' | 'tool' | 'replying';

export interface ReplyProcess {
  messageIds: string[];
  thoughts: number;
  tools: number;
  failures: number;
  incomplete: number;
  phase?: ProcessPhase;
}

export type ChatTimelineRow =
  | { message: Message; showThinking: boolean }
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

function appendProcessRows(turn: Message[], rows: ChatTimelineRow[], openProcesses: ReadonlySet<string>): boolean {
  const process: ReplyProcess = { messageIds: [], thoughts: 0, tools: 0, failures: 0, incomplete: 0 };
  for (const message of turn) {
    if (message.role === MessageRoleEnum.TOOL) {
      process.messageIds.push(message.id);
      process.tools++;
      if (message.toolCallStatus === ToolCallStatusEnum.Processing) process.phase = 'tool';
      if (message.toolCallStatus === ToolCallStatusEnum.Error) process.failures++;
      if (message.toolCallStatus === ToolCallStatusEnum.Placeholder) process.incomplete++;
    } else if (message.role === MessageRoleEnum.ASSISTANT) {
      if (isThought(message)) {
        process.messageIds.push(message.id);
        process.thoughts++;
      }
      if (message.status === MessageStatusEnum.Started) process.phase = message.isThinking ? 'thinking' : 'replying';
    }
  }

  const firstActivity = process.messageIds[0];
  const expanded = process.messageIds.some((id) => openProcesses.has(id));
  for (const message of turn) {
    if (message.id === firstActivity) rows.push({ process, expanded });
    if (message.role === MessageRoleEnum.TOOL) {
      if (!expanded) continue;
      const previous = rows.at(-1);
      if (previous && 'tools' in previous) previous.tools.push(message);
      else rows.push({ tools: [message] });
    } else {
      if (message.role === MessageRoleEnum.ASSISTANT && !message.content.trim() && !(expanded && message.thinkingContent)) continue;
      rows.push({ message, showThinking: expanded });
    }
  }
  return firstActivity !== undefined && process.phase !== undefined;
}

export function projectChatTimeline(messages: Message[], openProcesses: ReadonlySet<string>, defaultSessionId?: string) {
  const rows: ChatTimelineRow[] = [];
  let turn: Message[] = [];
  let turnSessionId: string | undefined;

  for (const message of messages) {
    const sessionId = message.sessionId ?? defaultSessionId;
    const startsTurn = message.role === MessageRoleEnum.USER;
    const changesSession = message.role !== MessageRoleEnum.SYSTEM && turnSessionId != null && sessionId != null && turnSessionId !== sessionId;
    if (startsTurn || changesSession) {
      appendProcessRows(turn, rows, openProcesses);
      turn = [];
      turnSessionId = undefined;
    }
    if (startsTurn) {
      rows.push({ message, showThinking: false });
    } else {
      turn.push(message);
    }
    if (message.role !== MessageRoleEnum.SYSTEM) turnSessionId = sessionId ?? turnSessionId;
  }
  const hasLiveProcess = appendProcessRows(turn, rows, openProcesses);
  return { rows, hasLiveProcess };
}
