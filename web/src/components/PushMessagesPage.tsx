import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { loadPushMessage, loadPushMessages } from '../api/pushMessages';
import type { PushMessage, PushMessagePage } from '../api/pushMessages';
import { assignMarkdownHeadingIds, type MarkdownOutlineItem } from '../utils/markdownOutline';
import { BackButton } from './BackButton';
import './PushMessagesPage.css';

export default function PushMessagesPage({ refreshKey }: { refreshKey: number }) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<PushMessagePage>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string>();
  const listRequest = useRef<AbortController | null>(null);

  const fetchList = useCallback(async (query: string, cursor?: string) => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    setLoading(true);
    setError('');
    try {
      const next = await loadPushMessages(query, cursor, request.signal);
      if (request.signal.aborted) return;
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
    const timer = window.setTimeout(() => void fetchList(query), query ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      listRequest.current?.abort();
    };
  }, [fetchList, query, refreshKey]);

  const dateTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });
  const updateQuery = (value: string) => {
    listRequest.current?.abort();
    setQuery(value);
    setPage(undefined);
    setError('');
    setLoading(true);
  };

  return (
    <main className={'push-messages-page' + (selectedId ? ' is-reading' : '')}>
      <aside className="push-message-library" aria-label={t('pushMessages.title')}>
        <div className="push-message-controls">
          <input
            type="search"
            value={query}
            onChange={event => updateQuery(event.target.value)}
            placeholder={t('pushMessages.search')}
            aria-label={t('pushMessages.search')}
          />
          <button type="button" disabled={loading} onClick={() => void fetchList(query)}>{t('pushMessages.refresh')}</button>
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
                    <span>{item.title}</span>
                    <time dateTime={new Date(item.createdAt).toISOString()}>{dateTime.format(item.createdAt)}</time>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {loading && <p className="push-message-status" role="status">{t('common.loading')}</p>}
          {error && <pre className="push-message-status push-message-error" role="alert">{error}</pre>}
          {!loading && !error && page?.messages.length === 0 && (
            <p className="push-message-status">{t(query.trim() ? 'pushMessages.noResults' : 'pushMessages.empty')}</p>
          )}
          {page?.nextCursor && (
            <button
              type="button"
              className="push-message-more"
              disabled={loading}
              onClick={() => void fetchList(query, page.nextCursor)}
            >{t('pushMessages.loadMore')}</button>
          )}
        </div>
      </aside>
      {selectedId ? (
        <PushMessageDetail
          key={selectedId + ':' + refreshKey}
          id={selectedId}
          dateTime={dateTime}
          onBack={() => setSelectedId(undefined)}
        />
      ) : (
        <p className="push-message-unselected">{t('pushMessages.select')}</p>
      )}
    </main>
  );
}

function PushMessageDetail({ id, dateTime, onBack }: { id: string; dateTime: Intl.DateTimeFormat; onBack: () => void }) {
  const { t } = useTranslation();
  const [message, setMessage] = useState<PushMessage>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    void loadPushMessage(id, request.signal).then(value => {
      if (!request.signal.aborted) setMessage(value);
    }).catch(cause => {
      if (!request.signal.aborted) setError(String(cause));
    });
    return () => request.abort();
  }, [id, revision]);

  return (
    <section className="push-message-reader">
      <div className="push-message-toolbar">
        <BackButton label={t('pushMessages.back')} onClick={onBack} />
      </div>
      {message && <PushMessageArticle message={message} dateTime={dateTime} />}
      {error ? (
        <div className="push-message-error" role="alert">
          <pre>{error}</pre>
          <button type="button" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('common.retry')}</button>
        </div>
      ) : !message && <p role="status">{t('common.loading')}</p>}
    </section>
  );
}

function PushMessageArticle({ message, dateTime }: { message: PushMessage; dateTime: Intl.DateTimeFormat }) {
  const { t } = useTranslation();
  const body = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<MarkdownOutlineItem[]>([]);

  useEffect(() => {
    if (body.current) setOutline(assignMarkdownHeadingIds(body.current));
  }, [message.content]);

  return (
    <article className="push-message-article">
      <header>
        <h2>{message.title}</h2>
        <time dateTime={new Date(message.createdAt).toISOString()}>{dateTime.format(message.createdAt)}</time>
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
