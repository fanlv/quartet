import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { ToolCallStatusEnum, type ToolMessage } from '../types';
import { toolActivityKind, toolActivityName, toolActivityTarget, type ToolActivityKind } from '../utils/chatToolActivity';
import type { ReplyProcess } from '../utils/chatTimeline';
import { ChatActivityIcon } from './ComposerIcons';
import { DurationBadge } from './DurationBadge';
import { MessageItem } from './MessageItem';

export function ReplyProcessSummary({ process, expanded, onToggle }: { process: ReplyProcess; expanded: boolean; onToggle: () => void }) {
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
            <span aria-live="polite">{t(`chat.replyProcess.${process.phase ?? 'ended'}`)}</span>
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

export function ToolActivityGroup({
  tools, openToolGroups, setOpenToolGroups, openToolCalls, setOpenToolCalls, jobId, workdir, shareToken,
}: {
  tools: ToolMessage[];
  openToolGroups: ReadonlySet<string>;
  setOpenToolGroups: Dispatch<SetStateAction<Set<string>>>;
  openToolCalls: ReadonlySet<string>;
  setOpenToolCalls: Dispatch<SetStateAction<Set<string>>>;
  jobId?: string;
  workdir?: string;
  shareToken?: string;
}) {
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
    <div className="message-item tool-group chat-activity-item">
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
