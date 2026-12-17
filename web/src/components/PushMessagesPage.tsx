import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { buildConfiguredFileLink, buildFileShareUrl } from '../api/fileShare';
import { loadPushMessage, loadPushMessages, markPushMessageRead, requestPushMessageShare } from '../api/pushMessages';
import type { PushMessage, PushMessagePage, PushMessageSummary } from '../api/pushMessages';
import { useAuthPrincipal } from '../auth';
import { copyToClipboard } from '../utils/clipboard';
import { assignMarkdownHeadingIds, observeMarkdownReadingPosition, type MarkdownOutlineItem } from '../utils/markdownOutline';
import { useReaderPreferences, type ReaderPreferences, type ReaderAppearance } from '../hooks/useReaderPreferences';
import { ReaderCodeBlock } from './ReaderCodeBlock';
import { ArticleLoadingSkeleton } from './LoadingSkeleton';
import { ReaderIcon, ReaderOutline, ReaderSettings } from './ReaderControls';
import { RefreshButton } from './RefreshButton';
import './RecordList.css';
import './PushMessagesPage.css';

function messageVersion({ id, createdAt }: PushMessageSummary) {
  return `${id}:${createdAt}`;
}

function pushMessageFileName(title: string) {
  return /\.(?:md|markdown)$/i.test(title) ? title : `${title}.md`;
}

export default function PushMessagesPage({ refreshKey }: { refreshKey: number }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<PushMessagePage>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [readReceipts, setReadReceipts] = useState<Record<string, number>>({});
  const { preferences, appearance, style, setPreferences } = useReaderPreferences('quartet-push-reader');
  const listRequest = useRef<AbortController | null>(null);
  const initialSelectionPending = useRef(true);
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
      if (!cursor && initialSelectionPending.current) {
        let firstUnread = next.messages.find(item => !item.readAt);
        if (!firstUnread && next.nextCursor) {
          const unreadPage = await loadPushMessages(undefined, true, request.signal);
          firstUnread = unreadPage.messages[0];
        }
        if (request.signal.aborted || !initialSelectionPending.current) return;
        initialSelectionPending.current = false;
        if (firstUnread) setSelectedId(firstUnread.id);
      }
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
    initialSelectionPending.current = false;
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
    <main
      className={'push-messages-page markdown-reader-theme' + (selectedId ? ' is-reading' : '')}
      data-appearance={appearance}
      data-reader-font={preferences.font}
      style={style}
    >
      <aside className="push-message-library" aria-label={t('pushMessages.inbox')}>
        <div className="push-message-controls">
          <h2>{t('pushMessages.inbox')}</h2>
          <div className="push-message-actions">
            <button type="button" ref={unreadFilter} aria-pressed={unreadOnly} onClick={toggleUnreadFilter}>
              {t('pushMessages.unreadOnly')}
            </button>
            <RefreshButton
              label={t('pushMessages.refresh')}
              loading={loading}
              disabled={loading}
              onClick={() => void fetchList()}
            />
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
                          initialSelectionPending.current = false;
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
          initialTitle={page?.messages.find(item => item.id === selectedId)?.title}
          dateTime={dateTime}
          readReceipts={readReceipts}
          preferences={preferences}
          appearance={appearance}
          onPreferencesChange={setPreferences}
          onRead={recordRead}
          onBack={() => {
            selectedButton.current ??= unreadFilter.current;
            setSelectedId(undefined);
          }}
        />
      ) : days.size > 0 && (
        <div className="push-message-unselected">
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
        <PushMessageIcon name="bell" />
      </span>
      <p>{children}</p>
    </div>
  );
}

const iconPaths = {
  back: 'm10 6-6 6 6 6m-6-6h16',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4',
  calendar: 'M8 3v4m8-4v4M4 11h16M6 5h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  check: 'm5 12 4 4L19 6',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6',
};

function PushMessageIcon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={iconPaths[name]} />
    </svg>
  );
}

function PushMessageDetail({ id, initialTitle, dateTime, readReceipts, preferences, appearance, onPreferencesChange, onRead, onBack }: {
  id: string;
  initialTitle?: string;
  dateTime: Intl.DateTimeFormat;
  readReceipts: Record<string, number>;
  preferences: ReaderPreferences;
  appearance: ReaderAppearance;
  onPreferencesChange: (preferences?: ReaderPreferences) => void;
  onRead: (message: PushMessageSummary, readAt: number) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const canShare = principal?.permissions.includes('file.share') ?? false;
  const [message, setMessage] = useState<PushMessage>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [shareToken, setShareToken] = useState<string>();
  const [sharing, setSharing] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [shareError, setShareError] = useState('');
  const shareRequest = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [source, setSource] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outline, setOutline] = useState<MarkdownOutlineItem[]>([]);
  const [currentHeading, setCurrentHeading] = useState<string>();
  const [progress, setProgress] = useState(0);
  const outlineId = useId();
  const settingsId = useId();
  const backButton = useRef<HTMLButtonElement>(null);
  const fullscreenButton = useRef<HTMLButtonElement>(null);
  const outlineButton = useRef<HTMLButtonElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const settingsCloseButton = useRef<HTMLButtonElement>(null);
  const settingsPanel = useRef<HTMLElement>(null);
  const readerScroll = useRef<HTMLDivElement>(null);
  const sourceScroll = useRef<HTMLDivElement>(null);
  const wasShowingSource = useRef(false);
  const markdown = useRef<HTMLDivElement>(null);
  const readingAnchor = useRef<{ element: Element; offset: number } | null>(null);

  useEffect(() => {
    const back = backButton.current;
    (back?.getClientRects().length ? back : readerScroll.current)?.focus({ preventScroll: true });
  }, []);

  const closeOutline = useCallback(() => {
    setOutlineOpen(false);
    outlineButton.current?.focus({ preventScroll: true });
  }, []);

  const rememberPosition = useCallback(() => {
    const scroll = readerScroll.current;
    if (scroll?.scrollTop && scroll.getClientRects().length) {
      const top = scroll.getBoundingClientRect().top;
      const blocks = scroll.querySelectorAll('.push-message-article > :not(.push-message-markdown), .push-message-markdown > *');
      const element = Array.from(blocks).find(block => block.getBoundingClientRect().bottom > top);
      if (element) readingAnchor.current = { element, offset: element.getBoundingClientRect().top - top };
    }
  }, []);

  const changeFullscreen = useCallback((fullscreen: boolean) => {
    rememberPosition();
    setOutlineOpen(false);
    setIsFullscreen(fullscreen);
    fullscreenButton.current?.focus({ preventScroll: true });
  }, [rememberPosition]);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    settingsButton.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    settingsCloseButton.current?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && !settingsPanel.current?.contains(target) && !settingsButton.current?.contains(target)) {
        setSettingsOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [settingsOpen]);

  const changeSource = useCallback((show: boolean) => {
    if (show) rememberPosition();
    setSource(show);
    setOutlineOpen(false);
    setSettingsOpen(false);
  }, [rememberPosition]);

  const changePreferences = (next?: ReaderPreferences) => {
    rememberPosition();
    onPreferencesChange(next);
  };

  useLayoutEffect(() => {
    if (source) return;
    const anchor = readingAnchor.current;
    const scroll = readerScroll.current;
    if (!anchor || !scroll) return;
    scroll.scrollTop += anchor.element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
    readingAnchor.current = null;
  }, [isFullscreen, source, preferences]);

  useLayoutEffect(() => {
    if (source) sourceScroll.current?.focus({ preventScroll: true });
    else if (wasShowingSource.current) readerScroll.current?.focus({ preventScroll: true });
    wasShowingSource.current = source;
  }, [source]);

  useEffect(() => {
    if (!isFullscreen && !outlineOpen && !settingsOpen && !source) return;
    const exitOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      if (settingsOpen) closeSettings();
      else if (outlineOpen && outlineButton.current?.getClientRects().length) closeOutline();
      else if (source) changeSource(false);
      else if (isFullscreen) changeFullscreen(false);
    };
    document.addEventListener('keydown', exitOnEscape);
    return () => document.removeEventListener('keydown', exitOnEscape);
  }, [isFullscreen, outlineOpen, settingsOpen, source, changeFullscreen, changeSource, closeOutline, closeSettings]);

  useLayoutEffect(() => {
    const scroll = readerScroll.current;
    const body = markdown.current;
    if (!scroll || !body || source) return;
    const items = assignMarkdownHeadingIds(body);
    setOutline(items);
    return observeMarkdownReadingPosition(scroll, body, items, (activeId, progress) => {
      setCurrentHeading(activeId);
      setProgress(progress);
    });
  }, [message, source]);

  const jumpTo = (id?: string) => {
    const scroll = readerScroll.current;
    if (!scroll) return;
    const heading = id ? markdown.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`) : null;
    if (outlineOpen && outlineButton.current?.getClientRects().length) setOutlineOpen(false);
    if (heading) heading.tabIndex = -1;
    (heading ?? scroll).focus({ preventScroll: true });
    scroll.scrollTo({
      top: heading ? scroll.scrollTop + heading.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 16 : 0,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  };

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

  useEffect(() => {
    if (!canShare || !message) return;
    const controller = new AbortController();
    const { signal } = controller;
    shareRequest.current = controller;
    void requestPushMessageShare(message, 'GET', signal).then(token => {
      if (!signal.aborted) setShareToken(token);
    }).catch(cause => {
      if (signal.aborted) return;
      setShareToken('');
      setShareError(String(cause));
    });
    return () => controller.abort();
  }, [canShare, message]);

  useEffect(() => {
    if (!shareCopied) return;
    const timeout = window.setTimeout(() => setShareCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [shareCopied]);

  const copyShareLink = async (message: PushMessage) => {
    const signal = shareRequest.current?.signal;
    if (!signal || signal.aborted || sharing) return;
    setSharing(true);
    setShareError('');
    setShareCopied(false);
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    const link = async () => {
      const token = shareToken || await requestPushMessageShare(message, 'POST', signal);
      signal.throwIfAborted();
      setShareToken(token);
      const result = await buildConfiguredFileLink(buildFileShareUrl(token, url), signal);
      signal.throwIfAborted();
      return result;
    };
    try {
      await copyToClipboard(link());
      if (!signal.aborted) setShareCopied(true);
    } catch (cause) {
      if (!signal.aborted) setShareError(String(cause));
    } finally {
      if (!signal.aborted) setSharing(false);
    }
  };

  const stopSharing = async (message: PushMessage) => {
    const signal = shareRequest.current?.signal;
    if (!signal || signal.aborted || sharing) return;
    setSharing(true);
    setShareError('');
    try {
      await requestPushMessageShare(message, 'DELETE', signal);
      if (signal.aborted) return;
      setShareToken('');
      setShareCopied(false);
    } catch (cause) {
      if (!signal.aborted) setShareError(String(cause));
    } finally {
      if (!signal.aborted) setSharing(false);
    }
  };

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
  const fullscreenLabel = t(isFullscreen ? 'pushMessages.exitFullscreen' : 'pushMessages.fullscreen');
  const sourceLabel = t(source ? 'pushMessages.returnToReading' : 'pushMessages.viewSource');
  const title = message?.title ?? initialTitle;
  const fileName = title ? pushMessageFileName(title) : '';

  return (
    <section className={'push-message-reader markdown-reader' + (isFullscreen ? ' is-fullscreen' : '')} aria-label={title}>
      <header className="push-message-toolbar">
        {!isFullscreen && (
          <button type="button" className="push-message-back" ref={backButton} onClick={onBack} aria-label={t('pushMessages.back')} title={t('pushMessages.back')}>
            <PushMessageIcon name="back" />
          </button>
        )}
        {fileName && (
          <div className="push-message-filename" title={fileName}>
            <PushMessageIcon name="file" /><span>{fileName}</span>
          </div>
        )}
        <div className="push-message-reader-actions">
          {message && (isRead ? (
            <span className="push-message-read-state" role="status" aria-label={t('pushMessages.read')}>
              <PushMessageIcon name="check" /><span>{t('pushMessages.read')}</span>
            </span>
          ) : (
            <button type="button" className="push-message-mark-read" aria-label={t('pushMessages.markRead')} title={t('pushMessages.markRead')} disabled={saving} onClick={() => void markRead(message)}>
              <PushMessageIcon name="check" /><span>{t('pushMessages.markRead')}</span>
            </button>
          ))}
          {canShare && message && (
            <>
              <button
                type="button"
                aria-label={t(shareToken ? 'filePreview.copyShareLink' : 'filePreview.share')}
                title={t(shareCopied ? 'filePreview.copied' : sharing ? 'filePreview.sharing' : shareToken ? 'filePreview.copyShareLink' : 'filePreview.share')}
                disabled={shareToken === undefined || sharing}
                onClick={() => void copyShareLink(message)}
              ><ReaderIcon name={shareCopied ? 'check' : shareToken ? 'link' : 'share'} /></button>
              {shareToken && (
                <button
                  type="button"
                  aria-label={t('filePreview.stopSharing')}
                  title={t('filePreview.stopSharing')}
                  disabled={sharing}
                  onClick={() => void stopSharing(message)}
                ><ReaderIcon name="unlink" /></button>
              )}
            </>
          )}
          {message && <>
            <button type="button" className="push-message-type" ref={settingsButton} aria-label={t('pushMessages.settings')} title={t('pushMessages.settings')}
              aria-haspopup="dialog" aria-expanded={settingsOpen} aria-controls={settingsOpen ? settingsId : undefined}
              onClick={() => { setOutlineOpen(false); setSettingsOpen(open => !open); }}>Aa</button>
            <button type="button" className="push-message-source-toggle" aria-label={sourceLabel} title={sourceLabel} aria-pressed={source} onClick={() => changeSource(!source)}>
              <ReaderIcon name={source ? 'eye' : 'code'} />
            </button>
          </>}
          {!source && outline.length > 0 && (
            <button
              type="button"
              className="reader-outline-toggle"
              ref={outlineButton}
              aria-controls={outlineId}
              aria-expanded={outlineOpen}
              aria-label={t('pushMessages.outline')}
              title={t('pushMessages.outline')}
              onClick={() => outlineOpen ? closeOutline() : setOutlineOpen(true)}
            ><ReaderIcon name="contents" /></button>
          )}
          <button
            type="button"
            ref={fullscreenButton}
            onClick={() => changeFullscreen(!isFullscreen)}
            aria-keyshortcuts={isFullscreen ? 'Escape' : undefined}
            aria-label={fullscreenLabel}
            title={fullscreenLabel}
          ><ReaderIcon name={isFullscreen ? 'collapse' : 'expand'} /></button>
        </div>
        {settingsOpen && (
          <ReaderSettings
            id={settingsId}
            panelRef={settingsPanel}
            closeRef={settingsCloseButton}
            preferences={preferences}
            onChange={changePreferences}
            onReset={() => changePreferences()}
            onClose={closeSettings}
            sourceAction={{ showingSource: source, onToggle: () => changeSource(!source) }}
          />
        )}
      </header>
      {message && !source && (
        <progress className="reader-progress reader-progress-strip" max={100} value={progress} aria-label={t('pushMessages.readingProgress')} />
      )}
      {readError && <pre className="push-message-action-error push-message-error" role="alert">{readError}</pre>}
      {shareError && <pre className="push-message-action-error push-message-error" role="alert">{shareError}</pre>}
      <div className="reader-layout">
        <div className="push-message-reader-scroll reader-scroll" ref={readerScroll} tabIndex={0} hidden={source}>
          {message && <PushMessageArticle message={message} dateTime={dateTime} bodyRef={markdown} appearance={appearance} />}
          {error ? (
            <div className="push-message-status push-message-error" role="alert">
              <pre>{error}</pre>
              <button type="button" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('common.retry')}</button>
            </div>
          ) : !message && <ArticleLoadingSkeleton className="push-message-article" label={t('common.loading')} showMetadata />}
        </div>
        {source && message && (
          <div className="push-message-reader-scroll" ref={sourceScroll} tabIndex={0} aria-label={t('pushMessages.markdownSource')}>
            <div className="push-message-article push-message-source">
              <h2>{t('pushMessages.markdownSource')}</h2>
              <pre>{message.content}</pre>
            </div>
          </div>
        )}
        {!source && outline.length > 0 && (
          <ReaderOutline
            id={outlineId}
            open={outlineOpen}
            items={outline}
            activeId={currentHeading}
            progress={progress}
            onClose={closeOutline}
            onSelect={jumpTo}
          />
        )}
      </div>
    </section>
  );
}

const PushMessageArticle = memo(function PushMessageArticle({ message, dateTime, bodyRef, appearance }: {
  message: PushMessage;
  dateTime: Intl.DateTimeFormat;
  bodyRef: Ref<HTMLDivElement>;
  appearance: ReaderAppearance;
}) {
  const markdownComponents = useMemo<Components>(() => ({
    table({ node: _node, ...props }) {
      return <div className="reader-table"><table {...props} /></div>;
    },
    pre({ node: _node, ...props }) {
      return <ReaderCodeBlock {...props} appearance={appearance} />;
    },
  }), [appearance]);
  return (
    <article className="push-message-article">
      <header>
        <h2>{message.title}</h2>
        <time dateTime={new Date(message.createdAt).toISOString()}>
          <PushMessageIcon name="calendar" />{dateTime.format(message.createdAt)}
        </time>
      </header>
      <div className="push-message-markdown reader-markdown" ref={bodyRef}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{message.content}</ReactMarkdown>
      </div>
    </article>
  );
});
