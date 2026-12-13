import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { JobAgentIdentity } from '../types';
import { AgentAvatar } from './AgentAvatar';
import { DurationBadge } from './DurationBadge';
import { PanelDialog } from './PanelDialog';
import './RecordList.css';
import './RunningChatSessions.css';

export interface RunningChatSession {
  jobId: string;
  agentId: string;
  sessionId: string;
  title: string;
  agent: JobAgentIdentity;
  startedAt: number;
}

export function RunningChatSessions({ sessions, stale, onOpen }: {
  sessions: RunningChatSession[];
  stale: boolean;
  onOpen: (jobId: string, agentId: string, sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const [showAll, setShowAll] = useState(false);
  const title = t('groupChat.runningSessions.title');
  const count = t(stale ? 'groupChat.runningSessions.staleCount' : 'groupChat.runningSessions.count', { count: sessions.length });

  const sessionButton = (session: RunningChatSession, preview: boolean) => {
    const agentName = session.agent.name || t('groupChat.runningSessions.agent');
    const sessionTitle = session.title.trim() || t('groupChat.runningSessions.untitled');
    return (
      <button className="running-chat-session" type="button" key={session.sessionId}
        data-session-id={session.sessionId} title={preview ? `${agentName} · ${sessionTitle}` : sessionTitle}
        onClick={() => {
          setShowAll(false);
          onOpen(session.jobId, session.agentId, session.sessionId);
        }}>
        <AgentAvatar name={agentName} avatarUrl={session.agent.avatarUrl} color={session.agent.color} size={24} />
        <span className="running-chat-session-details">
          <span className="running-chat-session-title">{sessionTitle}</span>
          {preview && (
            <span className="running-chat-session-meta">
              <span className="running-chat-session-agent">{agentName}</span>
              <DurationBadge key={session.startedAt} startedAt={session.startedAt} />
            </span>
          )}
        </span>
      </button>
    );
  };

  return (
    <>
      {sessions.length > 0 && (
        <section className="running-chat-sessions" aria-label={title} data-testid="running-chat-sessions">
          <span className="running-chat-count" data-stale={stale || undefined} role="status">{count}</span>
          <div className="running-chat-preview">
            {sessions.slice(0, 3).map(session => sessionButton(session, true))}
          </div>
          <button type="button" className="group-chat-button running-chat-all" aria-haspopup="dialog"
            onClick={() => setShowAll(true)}>{t('groupChat.runningSessions.viewAll')}</button>
        </section>
      )}
      {showAll && createPortal(
        <PanelDialog title={stale ? count : title} onClose={() => setShowAll(false)}
          className="running-chat-dialog" testId="running-chat-sessions-list">
          {sessions.length > 0 ? (
            <div className="running-chat-list-scroll">
              <ul className="record-list-surface running-chat-list" role="list">
                {sessions.map(session => <li key={session.sessionId}>{sessionButton(session, false)}</li>)}
              </ul>
            </div>
          ) : (
            <p className="running-chat-empty" role="status">{t('groupChat.runningSessions.empty')}</p>
          )}
        </PanelDialog>, document.body,
      )}
    </>
  );
}
