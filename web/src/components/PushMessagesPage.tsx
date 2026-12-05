import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { loadPushMessage, loadPushMessages, markPushMessageRead } from '../api/pushMessages';
import type { PushMessage, PushMessagePage, PushMessageSummary } from '../api/pushMessages';
import { assignMarkdownHeadingIds, type MarkdownOutlineItem } from '../utils/markdownOutline';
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
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [readReceipts, setReadReceipts] = useState<Record<string, number>>({});
  const listRequest = useRef<AbortController | null>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const unreadFilter = useRef<HTMLButtonElement>(null);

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
      const next = await loadPushMessages(cursor, unreadOnly, request.signal);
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
  }, [unreadOnly]);

  useEffect(() => {
    void fetchList();
    return () => listRequest.current?.abort();
  }, [fetchList, refreshKey]);

  useEffect(() => {
    if (selectedId || !selectedButton.current) return;
    const target = selectedButton.current.isConnected ? selectedButton.current : unreadFilter.current;
    target?.focus({ preventScroll: true });
    selectedButton.current = null;
  }, [selectedId]);

  const toggleUnreadFilter = () => {
    listRequest.current?.abort();
    setPage(undefined);
    setError('');
    setLoading(true);
    setUnreadOnly(value => !value);
  };

  const isUnread = (item: PushMessageSummary) => !item.readAt && !readReceipts[messageVersion(item)];
  const dateTime = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });
  const dayLabel = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' });
  const clock = new Intl.DateTimeFormat(i18n.resolvedLanguage, { timeStyle: 'short' });
  const days = new Map<string, PushMessageSummary[]>();
  for (const message of page?.messages ?? []) {
    if (unreadOnly && !isUnread(message)) continue;
    const day = dayLabel.format(message.createdAt);
    const group = days.get(day);
    if (group) group.push(message);
    else days.set(day, [message]);
  }

  return (
    <main className={'push-messages-page' + (selectedId ? ' is-reading' : '')}>
      <aside className="push-message-library record-list-surface" aria-label={t('pushMessages.inbox')}>
        <div className="push-message-controls">
          <h2>{t('pushMessages.inbox')}</h2>
          <div className="push-message-actions">
            <button type="button" ref={unreadFilter} aria-pressed={unreadOnly} onClick={toggleUnreadFilter}>
              {t('pushMessages.unreadOnly')}
            </button>
            <button type="button" disabled={loading} onClick={() => void fetchList()}>{t('pushMessages.refresh')}</button>
          </div>
        </div>
        <div className="push-message-list-scroll">
          {[...days].map(([day, messages]) => (
            <section className="push-message-day" key={day}>
              <h3>{day}</h3>
              <ul className="push-message-list">
                {messages.map(item => {
                  const unread = isUnread(item);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={event => {
                          selectedButton.current = event.currentTarget;
                          setSelectedId(item.id);
                        }}
                        aria-current={selectedId === item.id ? 'true' : undefined}
                        data-unread={unread || undefined}
                      >
                        <span className="push-message-summary">
                          <span className="push-message-title">{item.title}</span>
                          <time dateTime={new Date(item.createdAt).toISOString()} aria-label={dateTime.format(item.createdAt)}>{clock.format(item.createdAt)}</time>
                        </span>
                        {unread && (
                          <span className="push-message-unread">{t('pushMessages.unread')}</span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {loading && <p className="push-message-status" role="status">{t('common.loading')}</p>}
          {error && <pre className="push-message-status push-message-error" role="alert">{error}</pre>}
          {!loading && !error && page && !page.nextCursor && days.size === 0 && (
            <PushMessageNotice>{t(unreadOnly ? 'pushMessages.emptyUnread' : 'pushMessages.empty')}</PushMessageNotice>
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
      ) : days.size > 0 && (
        <div className="push-message-unselected record-list-surface">
          <PushMessageNotice>{t('pushMessages.select')}</PushMessageNotice>
        </div>
      )}
    </main>
  );
}

function PushMessageNotice({ children }: { children: ReactNode }) {
  return (
    <div className="push-message-notice">
      <span className="record-list-icon">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
        </svg>
      </span>
      <p>{children}</p>
    </div>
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
  const [isFullscreen, setIsFullscreen] = useState(false);
  const backButton = useRef<HTMLButtonElement>(null);
  const fullscreenButton = useRef<HTMLButtonElement>(null);
  const readerScroll = useRef<HTMLDivElement>(null);
  const readingAnchor = useRef<{ element: Element; offset: number } | null>(null);

  useEffect(() => {
    backButton.current?.focus({ preventScroll: true });
  }, []);

  const changeFullscreen = useCallback((fullscreen: boolean) => {
    const scroll = readerScroll.current;
    if (scroll?.scrollTop) {
      const top = scroll.getBoundingClientRect().top;
      const blocks = scroll.querySelectorAll('.push-message-article > :not(.push-message-markdown), .push-message-markdown > *');
      const element = Array.from(blocks).find(block => block.getBoundingClientRect().bottom > top);
      if (element) readingAnchor.current = { element, offset: element.getBoundingClientRect().top - top };
    }
    setIsFullscreen(fullscreen);
    fullscreenButton.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const anchor = readingAnchor.current;
    const scroll = readerScroll.current;
    if (!anchor || !scroll) return;
    scroll.scrollTop += anchor.element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
    readingAnchor.current = null;
  }, [isFullscreen]);

  useEffect(() => {
    if (!isFullscreen) return;
    const exitOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      changeFullscreen(false);
    };
    document.addEventListener('keydown', exitOnEscape);
    return () => document.removeEventListener('keydown', exitOnEscape);
  }, [isFullscreen, changeFullscreen]);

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
    <section className={'push-message-reader record-list-surface' + (isFullscreen ? ' is-fullscreen' : '')} aria-label={message?.title}>
      <div className="push-message-toolbar">
        {!isFullscreen && (
          <button type="button" className="push-message-back" ref={backButton} onClick={onBack}>{t('pushMessages.back')}</button>
        )}
        <button
          type="button"
          className="push-message-fullscreen-toggle"
          ref={fullscreenButton}
          onClick={() => changeFullscreen(!isFullscreen)}
          aria-keyshortcuts={isFullscreen ? 'Escape' : undefined}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={isFullscreen ? 'M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6' : 'M9 3H3v6m12-6h6v6M3 15v6h6m12 0h6v-6'} />
          </svg>
          {t(isFullscreen ? 'pushMessages.exitFullscreen' : 'pushMessages.fullscreen')}
        </button>
      </div>
      <div className="push-message-reader-scroll" ref={readerScroll} tabIndex={0}>
        {message && (
          <PushMessageArticle message={message} dateTime={dateTime} readError={readError}>
            {isRead ? (
              <span className="push-message-read-state" role="status">{t('pushMessages.read')}</span>
            ) : (
              <button type="button" className="push-message-mark-read" disabled={saving} onClick={() => void markRead(message)}>
                {t('pushMessages.markRead')}
              </button>
            )}
          </PushMessageArticle>
        )}
        {error ? (
          <div className="push-message-status push-message-error" role="alert">
            <pre>{error}</pre>
            <button type="button" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('common.retry')}</button>
          </div>
        ) : !message && <p className="push-message-status" role="status">{t('common.loading')}</p>}
      </div>
    </section>
  );
}

function PushMessageArticle({ message, dateTime, readError, children }: {
  message: PushMessage;
  dateTime: Intl.DateTimeFormat;
  readError: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const body = useRef<HTMLDivElement>(null);
  const [outline, setOutline] = useState<MarkdownOutlineItem[]>([]);

  useEffect(() => {
    if (body.current) setOutline(assignMarkdownHeadingIds(body.current));
  }, [message.content]);

  return (
    <article className="push-message-article">
      <header>
        <div className="push-message-heading">
          <h2>{message.title}</h2>
          <time dateTime={new Date(message.createdAt).toISOString()}>{dateTime.format(message.createdAt)}</time>
        </div>
        <div className="push-message-read-action">
          {children}
        </div>
      </header>
      {readError && <pre className="push-message-error" role="alert">{readError}</pre>}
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
