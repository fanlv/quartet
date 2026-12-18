import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MessageRoleEnum, MessageStatusEnum, ToolCallStatusEnum,
  type AssistantMessage, type FileAttachment, type JobAgentIdentity, type Message, type RoundUsage,
} from '../types';
import { projectChatTimeline } from '../utils/chatTimeline';
import { ReplyProcessSummary, ToolActivityGroup } from './ChatExecution';
import { ChatActivityIcon } from './ComposerIcons';
import { MessageItem } from './MessageItem';

interface GroupActivity {
  id: string;
  kind: 'thought' | 'tool';
  content: string;
  startedAt?: number;
  finishedAt?: number;
  inProgress?: boolean;
  toolCallName?: string;
  toolCallArgs?: string;
  toolCallStatus?: ToolCallStatusEnum;
  placeholderReason?: string;
}

export interface GroupMessage {
  id: string;
  jobId: string;
  sessionId: string;
  agentId: string;
  workdir: string;
  agent: JobAgentIdentity;
  title: string;
  timestamp: number;
  role: MessageRoleEnum.USER | MessageRoleEnum.ASSISTANT;
  content: string;
  state?: string;
  error?: string;
  quote?: string;
  replyTo?: string;
  replyToSessionId?: string;
  question?: string;
  questionId?: string;
  imageUrls?: string[];
  fileAttachments?: FileAttachment[];
  aiProviderId?: string;
  modelId?: string;
  thoughtLevel?: string;
  startedAt?: number;
  finishedAt?: number;
  roundUsage?: RoundUsage;
  replying?: boolean;
  activity?: GroupActivity[];
  references?: string[];
}

function activityMessage(activity: GroupActivity, row: GroupMessage, isRunning: boolean): Message {
  const base = {
    id: activity.kind + ':' + activity.id,
    sessionId: row.sessionId,
    createdAt: activity.startedAt ?? row.timestamp,
    startedAt: activity.startedAt,
    finishedAt: activity.finishedAt,
  };
  if (activity.kind === 'tool') {
    const status = activity.toolCallStatus ?? ToolCallStatusEnum.Processing;
    const toolCallStatus = !isRunning && status === ToolCallStatusEnum.Processing
      ? ToolCallStatusEnum.Placeholder : status;
    return {
      ...base,
      role: MessageRoleEnum.TOOL,
      content: activity.content,
      status: toolCallStatus === ToolCallStatusEnum.Processing ? MessageStatusEnum.Started : MessageStatusEnum.Finished,
      toolCallId: activity.id,
      toolCallName: activity.toolCallName === 'undefined' ? '' : activity.toolCallName ?? '',
      toolCallArgs: activity.toolCallArgs ?? '',
      toolCallStatus,
      placeholderReason: activity.placeholderReason,
    };
  }
  const isThinking = isRunning && activity.inProgress;
  return {
    ...base,
    role: MessageRoleEnum.ASSISTANT,
    content: '',
    status: isThinking ? MessageStatusEnum.Started : MessageStatusEnum.Finished,
    thinkingContent: activity.content,
    isThinking,
    thinkingFinishedAt: activity.finishedAt,
  };
}

export function GroupChatReply({ row, footerActions, onBrowse }: { row: GroupMessage; footerActions: ReactNode; onBrowse: () => void }) {
  const { t } = useTranslation();
  const [processOpen, setProcessOpen] = useState(false);
  const [openToolGroups, setOpenToolGroups] = useState<Set<string>>(new Set());
  const [openToolCalls, setOpenToolCalls] = useState<Set<string>>(new Set());
  const isRunning = row.state === 'streaming';
  const { reply, rows, phase, hasLiveProcess, hasReply } = useMemo(() => {
    const messages = (row.activity ?? []).map(activity => activityMessage(activity, row, isRunning));
    const openProcesses = new Set(processOpen ? messages.map(message => message.id) : []);
    const reply: AssistantMessage = {
      id: row.id,
      role: MessageRoleEnum.ASSISTANT,
      status: isRunning && row.replying ? MessageStatusEnum.Started : MessageStatusEnum.Finished,
      sessionId: row.sessionId,
      content: row.content,
      createdAt: row.timestamp,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      roundUsage: row.roundUsage,
    };
    messages.push(reply);
    const projection = projectChatTimeline(messages, openProcesses, {
      defaultSessionId: row.sessionId,
      isRunning,
      activeRoundStartedAt: row.startedAt ?? row.timestamp,
    });
    const hasReply = projection.rows.some(item => 'message' in item && item.message.id === reply.id);
    return { ...projection, reply, hasReply };
  }, [row, processOpen, isRunning]);

  return (
    <div className="group-chat-reply-content">
      {rows.map(item => {
        if ('process' in item) {
          return (
            <ReplyProcessSummary key="process" process={item.process} expanded={item.expanded} onToggle={() => {
              onBrowse();
              setProcessOpen(current => !current);
            }} />
          );
        }
        if ('tools' in item) {
          return (
            <ToolActivityGroup
              key={item.tools[0].id}
              tools={item.tools}
              openToolGroups={openToolGroups}
              setOpenToolGroups={setOpenToolGroups}
              openToolCalls={openToolCalls}
              setOpenToolCalls={setOpenToolCalls}
              jobId={row.jobId}
              workdir={row.workdir}
            />
          );
        }
        if ('message' in item) {
          return <MessageItem key={item.message.id} message={item.message} showThinking={item.showThinking}
            jobId={row.jobId} workdir={row.workdir} footerActions={item.message.id === reply.id ? footerActions : undefined}
            showReplyFooter={item.showReplyFooter} roundStartedAt={item.roundElapsed?.startedAt} roundFinishedAt={item.roundElapsed?.finishedAt} />;
        }
        return null;
      })}
      {isRunning && !hasLiveProcess && (!row.content || !row.replying) && (
        <div className="chat-activity-row group-chat-reply-progress" role="status">
          <ChatActivityIcon kind="running" className="chat-activity-icon activity-running-icon" />
          {t(`chat.replyProcess.${phase ?? 'waiting'}`)}
        </div>
      )}
      {!hasReply && <MessageItem message={reply} jobId={row.jobId} workdir={row.workdir} footerActions={footerActions}
        roundStartedAt={isRunning || row.finishedAt != null ? row.startedAt : undefined} roundFinishedAt={row.finishedAt} />}
    </div>
  );
}
