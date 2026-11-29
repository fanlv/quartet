import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { loadPushMessage, loadPushMessages, markPushMessageRead } from '../api/pushMessages';
import type { PushMessage, PushMessagePage, PushMessageSummary } from '../api/pushMessages';
import { assignMarkdownHeadingIds, type MarkdownOutlineItem } from '../utils/markdownOutline';
import { BackButton } from './BackButton';
import './RecordList.css';
import './PushMessagesPage.css';

function messageVersion({ id, createdAt }: PushMessageSummary) {
  return `${id}:${createdAt}`;
}

export default function PushMessagesPage({ refreshKey }: { refreshKey: number }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<PushMessagePage>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string>();
  const [readReceipts, setReadReceipts] = useState<Record<string, number>>({});
  const listRequest = useRef<AbortController | null>(null);

  const recordRead = useCallback((message: PushMessageSummary, readAt: number) => {
    const key = messageVersion(message);
    setReadReceipts(previous => previous[key] ? previous : { ...previous, [key]: readAt });
  }, []);

  const fetchList = useCallback(async (cursor?: string) => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    setLoading(true);
    setError('');
    try {
      const next = await loadPushMessages(cursor, request.signal);
      if (request.signal.aborted) return;
      const receipts = next.messages.flatMap(item => item.readAt ? [[messageVersion(item), item.readAt] as const] : []);
      if (receipts.length) setReadReceipts(previous => ({ ...previous, ...Object.fromEntries(receipts) }));
      setPage(previous => ({
        ...next,
        messages: cursor ? [...(previous?.messages ?? []), ...next.messages] : next.messages,
      }));
    } catch (cause) {
      if (!request.signal.aborted) setError(String(cause));
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchList();
    return () => listRequest.current?.abort();
  }, [fetchList, refreshKey]);

  const dateTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });

  return (
    <main className={'push-messages-page' + (selectedId ? ' is-reading' : '')}>
      <aside className="push-message-library" aria-label={t('pushMessages.title')}>
        <div className="push-message-controls">
          <button type="button" disabled={loading} onClick={() => void fetchList()}>{t('pushMessages.refresh')}</button>
        </div>
        <div className="push-message-list-scroll">
          {!!page?.messages.length && (
            <ul className="push-message-list">
              {page.messages.map(item => (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    aria-current={selectedId === item.id ? 'true' : undefined}
                  >
                    <span className="push-message-title">{item.title}</span>
                    <span className="push-message-metadata">
                      <time dateTime={new Date(item.createdAt).toISOString()}>{dateTime.format(item.createdAt)}</time>
                      {!item.readAt && !readReceipts[messageVersion(item)] && (
                        <span className="push-message-unread">{t('pushMessages.unread')}</span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {loading && <p className="push-message-status" role="status">{t('common.loading')}</p>}
          {error && <pre className="push-message-status push-message-error" role="alert">{error}</pre>}
          {!loading && !error && page?.messages.length === 0 && (
            <p className="push-message-status">{t('pushMessages.empty')}</p>
          )}
          {page?.nextCursor && (
            <button
              type="button"
              className="push-message-more"
              disabled={loading}
              onClick={() => void fetchList(page.nextCursor)}
            >{t('pushMessages.loadMore')}</button>
          )}
        </div>
      </aside>
      {selectedId ? (
        <PushMessageDetail
          key={selectedId + ':' + refreshKey}
          id={selectedId}
          dateTime={dateTime}
          readReceipts={readReceipts}
          onRead={recordRead}
          onBack={() => setSelectedId(undefined)}
        />
      ) : !!page?.messages.length && (
        <p className="push-message-unselected">{t('pushMessages.select')}</p>
      )}
    </main>
  );
}

function PushMessageDetail({ id, dateTime, readReceipts, onRead, onBack }: {
  id: string;
  dateTime: Intl.DateTimeFormat;
  readReceipts: Record<string, number>;
  onRead: (message: PushMessageSummary, readAt: number) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const [message, setMessage] = useState<PushMessage>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    void loadPushMessage(id, request.signal).then(value => {
      if (request.signal.aborted) return;
      setMessage(value);
      if (value.readAt) onRead(value, value.readAt);
    }).catch(cause => {
      if (!request.signal.aborted) setError(String(cause));
    });
    return () => request.abort();
  }, [id, revision, onRead]);

  const markRead = async (message: PushMessage) => {
    setSaving(true);
    setReadError('');
    try {
      onRead(message, await markPushMessageRead(message));
    } catch (cause) {
      setReadError(String(cause));
    } finally {
      setSaving(false);
    }
  };

  const isRead = !!message && !!(message.readAt || readReceipts[messageVersion(message)]);

  return (
    <section className="push-message-reader">
      <div className="push-message-toolbar">
        <BackButton label={t('pushMessages.back')} onClick={onBack} />
      </div>
      {message && (
        <PushMessageArticle message={message} dateTime={dateTime}>
          {isRead ? (
            <span className="push-message-read-state" role="status">{t('pushMessages.read')}</span>
          ) : (
            <button type="button" className="push-message-mark-read" disabled={saving} onClick={() => void markRead(message)}>
              {t('pushMessages.markRead')}
            </button>
          )}
          {readError && <pre className="push-message-error" role="alert">{readError}</pre>}
        </PushMessageArticle>
      )}
      {error ? (
        <div className="push-message-error" role="alert">
          <pre>{error}</pre>
          <button type="button" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('common.retry')}</button>
        </div>
      ) : !message && <p className="push-message-status" role="status">{t('common.loading')}</p>}
    </section>
  );
}

function PushMessageArticle({ message, dateTime, children }: {
  message: PushMessage;
  dateTime: Intl.DateTimeFormat;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const body = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<MarkdownOutlineItem[]>([]);

  useEffect(() => {
    if (body.current) setOutline(assignMarkdownHeadingIds(body.current));
  }, [message.content]);

  return (
    <article className="push-message-article record-list-surface">
      <header>
        <h2>{message.title}</h2>
        <div className="push-message-metadata">
          <time dateTime={new Date(message.createdAt).toISOString()}>{dateTime.format(message.createdAt)}</time>
          {children}
        </div>
      </header>
      {!!outline.length && (
        <details className="push-message-outline">
          <summary>{t('filePreview.outline')}</summary>
          <ul>
            {outline.map(item => (
              <li key={item.id} style={{ marginInlineStart: item.depth * 12 }}>
                <button type="button" onClick={() => body.current?.querySelector('#' + CSS.escape(item.id))?.scrollIntoView({ block: 'start' })}>
                  {item.label}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="push-message-markdown" ref={body}>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
      </div>
    </article>
  );
}
