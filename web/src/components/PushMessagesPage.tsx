import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { loadPushMessage, loadPushMessages } from '../api/pushMessages';
import type { PushMessage, PushMessagePage } from '../api/pushMessages';
import { BackButton } from './BackButton';
import './PushMessagesPage.css';

export default function PushMessagesPage() {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<PushMessagePage>();
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(false);
  const [messageId, setMessageId] = useState<string>();
  const [message, setMessage] = useState<PushMessage>();
  const [messageError, setMessageError] = useState('');
  const [detailRevision, setDetailRevision] = useState(0);
  const listRequest = useRef<AbortController | null>(null);

  const fetchList = useCallback(async (cursor?: string) => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    setListLoading(true);
    setListError('');
    try {
      const next = await loadPushMessages(cursor, request.signal);
      if (request.signal.aborted) return;
      setPage(previous => ({
        ...next,
        messages: cursor ? [...(previous?.messages ?? []), ...next.messages] : next.messages,
      }));
    } catch (error) {
      if (!request.signal.aborted) setListError(String(error));
    } finally {
      if (!request.signal.aborted) setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchList();
    return () => listRequest.current?.abort();
  }, [fetchList]);

  useEffect(() => {
    if (!messageId) return;
    const request = new AbortController();
    void loadPushMessage(messageId, request.signal).then(value => {
      if (!request.signal.aborted) setMessage(value);
    }).catch(error => {
      if (!request.signal.aborted) setMessageError(String(error));
    });
    return () => request.abort();
  }, [messageId, detailRevision]);

  const dateTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });
  const open = (id?: string) => {
    setMessage(undefined);
    setMessageError('');
    setMessageId(id);
  };

  if (messageId) {
    return (
      <main className="push-messages-page" key={messageId}>
        <div className="push-message-toolbar">
          <BackButton label={t('pushMessages.back')} onClick={() => open()} />
        </div>
        {message && (
          <article className="push-message-article">
            <header>
              <h2>{message.title}</h2>
              <time dateTime={new Date(message.createdAt).toISOString()}>{dateTime.format(message.createdAt)}</time>
            </header>
            <div className="push-message-markdown">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
            </div>
          </article>
        )}
        {messageError ? (
          <div className="push-message-error" role="alert">
            <pre>{messageError}</pre>
            <button onClick={() => { setMessageError(''); setDetailRevision(value => value + 1); }}>{t('common.retry')}</button>
          </div>
        ) : !message && <p role="status">{t('common.loading')}</p>}
      </main>
    );
  }

  return (
    <main className="push-messages-page">
      <div className="push-message-toolbar">
        <button disabled={listLoading} onClick={() => void fetchList()}>{t('pushMessages.refresh')}</button>
      </div>
      {page && page.messages.length > 0 && (
        <ul className="push-message-list">
          {page.messages.map(item => (
            <li key={item.id}>
              <button type="button" onClick={() => open(item.id)}>
                <span>{item.title}</span>
                <time dateTime={new Date(item.createdAt).toISOString()}>{dateTime.format(item.createdAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      )}
      {listLoading && <p role="status">{t('common.loading')}</p>}
      {listError && <pre className="push-message-error" role="alert">{listError}</pre>}
      {!listLoading && !listError && page?.messages.length === 0 && <p>{t('pushMessages.empty')}</p>}
      {page?.nextCursor && (
        <button className="push-message-more" disabled={listLoading} onClick={() => void fetchList(page.nextCursor)}>
          {t('pushMessages.loadMore')}
        </button>
      )}
    </main>
  );
}
