import { isValidElement, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { loadPushMessage, loadPushMessages, markPushMessageRead } from '../api/pushMessages';
import type { PushMessage, PushMessagePage, PushMessageSummary } from '../api/pushMessages';
import { assignMarkdownHeadingIds, type MarkdownOutlineItem } from '../utils/markdownOutline';
import { loadReaderPreferences, pushMessageFileName, saveReaderPreferences, type PushReaderPreferences, type ReaderAppearance } from '../utils/pushReader';
import { tokenizeLine } from '../utils/syntaxHighlight';
import { MermaidDiagram } from './MermaidDiagram';
import { PushReaderSettings } from './PushReaderSettings';
import './RecordList.css';
import './PushMessagesPage.css';

function messageVersion({ id, createdAt }: PushMessageSummary) {
  return `${id}:${createdAt}`;
}

const darkModeQuery = '(prefers-color-scheme: dark)';

function systemAppearance(): ReaderAppearance {
  const applicationTheme = document.documentElement.dataset.theme;
  if (applicationTheme === 'light' || applicationTheme === 'dark') return applicationTheme;
  return window.matchMedia?.(darkModeQuery).matches ? 'dark' : 'light';
}

function watchSystemAppearance(onChange: () => void) {
  const media = window.matchMedia?.(darkModeQuery);
  media?.addEventListener('change', onChange);
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => {
    media?.removeEventListener('change', onChange);
    observer.disconnect();
  };
}

export default function PushMessagesPage({ refreshKey }: { refreshKey: number }) {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<PushMessagePage>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [readReceipts, setReadReceipts] = useState<Record<string, number>>({});
  const [preferences, setPreferences] = useState(loadReaderPreferences);
  const systemTheme = useSyncExternalStore(watchSystemAppearance, systemAppearance);
  const appearance = preferences.appearance === 'system' ? systemTheme : preferences.appearance;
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

  useEffect(() => { saveReaderPreferences(preferences); }, [preferences]);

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
    <main
      className={'push-messages-page' + (selectedId ? ' is-reading' : '')}
      data-appearance={appearance}
      data-reader-font={preferences.font}
      style={{
        '--push-reader-size': `${preferences.size / 16}rem`,
        '--push-reader-leading': preferences.line,
        '--push-reader-measure': `${preferences.width / 16}rem`,
      } as CSSProperties}
    >
      <aside className="push-message-library" aria-label={t('pushMessages.inbox')}>
        <div className="push-message-controls">
          <h2>{t('pushMessages.inbox')}</h2>
          <div className="push-message-actions">
            <button type="button" ref={unreadFilter} aria-pressed={unreadOnly} onClick={toggleUnreadFilter}>
              {t('pushMessages.unreadOnly')}
            </button>
            <button
              type="button"
              aria-label={t('pushMessages.refresh')}
              title={t('pushMessages.refresh')}
              disabled={loading}
              onClick={() => void fetchList()}
            ><PushMessageIcon name="refresh" /></button>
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
          initialTitle={page?.messages.find(item => item.id === selectedId)?.title}
          dateTime={dateTime}
          readReceipts={readReceipts}
          preferences={preferences}
          appearance={appearance}
          onPreferencesChange={setPreferences}
          onRead={recordRead}
          onBack={() => setSelectedId(undefined)}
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
  close: 'm6 6 12 12M18 6 6 18',
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-14-2 16',
  contents: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  eye: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  expand: 'M9 3H3v6m12-6h6v6M3 15v6h6m6 0h6v-6',
  collapse: 'M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6',
  moon: 'M20.9 13.35A9 9 0 0 1 10.65 3.1 9 9 0 1 0 20.9 13.35z',
  refresh: 'M20 7v5h-5M4 17v-5h5m-4.5 0a7.5 7.5 0 0 1 13.6-4.4L20 12M4 12l1.9 4.4a7.5 7.5 0 0 0 13.6-4.4',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5m-3 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  top: 'm6 10 6-6 6 6m-6-6v16',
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
  preferences: PushReaderPreferences;
  appearance: ReaderAppearance;
  onPreferencesChange: (preferences: PushReaderPreferences) => void;
  onRead: (message: PushMessageSummary, readAt: number) => void;
  onBack: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [message, setMessage] = useState<PushMessage>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [saving, setSaving] = useState(false);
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
  const outlineCloseButton = useRef<HTMLButtonElement>(null);
  const outlineList = useRef<HTMLUListElement>(null);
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

  useEffect(() => {
    if (!outlineOpen) return;
    outlineCloseButton.current?.focus({ preventScroll: true });
    const scroll = readerScroll.current;
    if (!scroll) return;
    const resize = new ResizeObserver(() => {
      if (!outlineButton.current?.getClientRects().length) setOutlineOpen(false);
    });
    resize.observe(scroll);
    return () => resize.disconnect();
  }, [outlineOpen]);

  useLayoutEffect(() => {
    const list = outlineList.current;
    const active = list?.querySelector('[aria-current="location"]');
    if (!list?.clientHeight || !active) return;
    const row = active.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
    else if (row.top < viewport.top) list.scrollTop += row.top - viewport.top;
  }, [currentHeading, outlineOpen]);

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

  const changePreferences = (next: PushReaderPreferences) => {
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
    const headings = items.flatMap(item => {
      const heading = body.querySelector<HTMLHeadingElement>(`#${CSS.escape(item.id)}`);
      return heading ? [heading] : [];
    });

    let frame = 0;
    const update = () => {
      const max = scroll.scrollHeight - scroll.clientHeight;
      const offset = scroll.scrollTop;
      setProgress(max > 0 ? Math.max(0, Math.min(100, Math.round(100 * offset / max))) : 100);

      const visibleTop = scroll.getBoundingClientRect().top + 32;
      let current = headings[0]?.id;
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top > visibleTop) break;
        current = heading.id;
      }
      setCurrentHeading(max > 0 && offset >= max - 2 ? headings.at(-1)?.id : current);
    };
    const scheduleUpdate = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    update();
    const resize = new ResizeObserver(scheduleUpdate);
    resize.observe(scroll);
    if (body.parentElement) resize.observe(body.parentElement);
    scroll.addEventListener('scroll', scheduleUpdate, { passive: true });
    return () => {
      resize.disconnect();
      scroll.removeEventListener('scroll', scheduleUpdate);
      cancelAnimationFrame(frame);
    };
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
  const appearanceLabel = t(appearance === 'dark' ? 'pushMessages.useLightAppearance' : 'pushMessages.useDarkAppearance');
  const title = message?.title ?? initialTitle;
  const fileName = title ? pushMessageFileName(title) : '';

  return (
    <section className={'push-message-reader' + (isFullscreen ? ' is-fullscreen' : '')} aria-label={title}>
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
          {message && <>
            <button type="button" className="push-message-type" ref={settingsButton} aria-label={t('pushMessages.settings')} title={t('pushMessages.settings')}
              aria-haspopup="dialog" aria-expanded={settingsOpen} aria-controls={settingsOpen ? settingsId : undefined}
              onClick={() => { setOutlineOpen(false); setSettingsOpen(open => !open); }}>Aa</button>
            <button type="button" className="push-message-appearance" aria-label={appearanceLabel} title={appearanceLabel}
              onClick={() => changePreferences({ ...preferences, appearance: appearance === 'dark' ? 'light' : 'dark' })}>
              <PushMessageIcon name={appearance === 'dark' ? 'sun' : 'moon'} />
            </button>
            <button type="button" className="push-message-source-toggle" aria-label={sourceLabel} title={sourceLabel} aria-pressed={source} onClick={() => changeSource(!source)}>
              <PushMessageIcon name={source ? 'eye' : 'code'} />
            </button>
          </>}
          {!source && outline.length > 0 && (
            <button
              type="button"
              className="push-message-outline-toggle"
              ref={outlineButton}
              aria-controls={outlineId}
              aria-expanded={outlineOpen}
              aria-label={t('pushMessages.outline')}
              title={t('pushMessages.outline')}
              onClick={() => outlineOpen ? closeOutline() : setOutlineOpen(true)}
            ><PushMessageIcon name="contents" /></button>
          )}
          <button
            type="button"
            ref={fullscreenButton}
            onClick={() => changeFullscreen(!isFullscreen)}
            aria-keyshortcuts={isFullscreen ? 'Escape' : undefined}
            aria-label={fullscreenLabel}
            title={fullscreenLabel}
          ><PushMessageIcon name={isFullscreen ? 'collapse' : 'expand'} /></button>
        </div>
        {settingsOpen && (
          <PushReaderSettings id={settingsId} panelRef={settingsPanel} closeRef={settingsCloseButton} preferences={preferences} source={source}
            onChange={changePreferences} onClose={closeSettings} onToggleSource={() => changeSource(!source)} />
        )}
      </header>
      {message && !source && (
        <progress className="push-message-progress push-message-progress-strip" max={100} value={progress} aria-label={t('pushMessages.readingProgress')} />
      )}
      {readError && <pre className="push-message-read-error push-message-error" role="alert">{readError}</pre>}
      <div className="push-message-reader-layout">
        <div className="push-message-reader-scroll" ref={readerScroll} tabIndex={0} hidden={source}>
          {message && <PushMessageArticle message={message} dateTime={dateTime} bodyRef={markdown} appearance={appearance} />}
          {error ? (
            <div className="push-message-status push-message-error" role="alert">
              <pre>{error}</pre>
              <button type="button" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('common.retry')}</button>
            </div>
          ) : !message && <p className="push-message-status" role="status">{t('common.loading')}</p>}
        </div>
        {source && message && (
          <div className="push-message-reader-scroll" ref={sourceScroll} tabIndex={0} aria-label={t('pushMessages.markdownSource')}>
            <div className="push-message-article push-message-source">
              <h2>{t('pushMessages.markdownSource')}</h2>
              <pre>{message.content}</pre>
            </div>
          </div>
        )}
        {outlineOpen && (
          <button type="button" className="push-message-outline-scrim" tabIndex={-1} aria-label={t('common.close')} onClick={closeOutline} />
        )}
        {!source && outline.length > 0 && (
          <nav className={'push-message-outline' + (outlineOpen ? ' is-open' : '')} id={outlineId} aria-label={t('pushMessages.outline')}>
            <div className="push-message-outline-heading">
              <PushMessageIcon name="contents" />
              <h3>{t('pushMessages.outline')}</h3>
              <button type="button" ref={outlineCloseButton} onClick={closeOutline} aria-label={t('common.close')} title={t('common.close')}>
                <PushMessageIcon name="close" />
              </button>
            </div>
            <ul ref={outlineList}>
              {outline.map(item => (
                <li key={item.id}>
                  <button
                    type="button"
                    style={{ paddingInlineStart: 12 + item.depth * 10 }}
                    aria-current={currentHeading === item.id ? 'location' : undefined}
                    onClick={() => jumpTo(item.id)}
                  >{item.label}</button>
                </li>
              ))}
            </ul>
            <div className="push-message-outline-footer">
              <div className="push-message-progress-label">
                <span>{t('pushMessages.readingProgress')}</span>
                <span>{(progress / 100).toLocaleString(i18n.resolvedLanguage, { style: 'percent' })}</span>
              </div>
              <progress className="push-message-progress" max={100} value={progress} aria-hidden="true" />
              <button type="button" onClick={() => jumpTo()}><PushMessageIcon name="top" />{t('pushMessages.backToTop')}</button>
            </div>
          </nav>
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
      return <div className="push-message-table"><table {...props} /></div>;
    },
    pre({ node: _node, children, ...props }) {
      if (!isValidElement<{ className?: string; children?: ReactNode }>(children) || typeof children.props.children !== 'string') {
        return <pre {...props}>{children}</pre>;
      }
      const language = children.props.className?.match(/\blanguage-([\w+.-]+)/)?.[1].toLowerCase();
      const code = children.props.children;
      if (language === 'mermaid') return <MermaidDiagram source={code.trimEnd()} appearance={appearance} />;
      if (!language) return <pre {...props}>{children}</pre>;
      const lines = code.length <= 60_000 ? code.split('\n') : null;
      return (
        <div className="push-message-code">
          <div className="push-message-code-language">{language}</div>
          <pre {...props}><code>{lines ? lines.map((line, index) => (
            <span key={index}>{index > 0 && '\n'}{tokenizeLine(line, language).map((token, tokenIndex) => (
              token.type ? <span key={tokenIndex} className={`hl-${token.type}`}>{token.value}</span> : token.value
            ))}</span>
          )) : code}</code></pre>
        </div>
      );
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
      <div className="push-message-markdown" ref={bodyRef}>
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{message.content}</ReactMarkdown>
      </div>
    </article>
  );
});
