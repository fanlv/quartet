import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import type { JobListCache } from '../hooks/useJobList';
import { copyToClipboard } from '../utils/clipboard';
import './ConnectionIndicator.css';

export function ConnectionIndicator({ cache }: { cache?: JobListCache }) {
  const { t } = useTranslation();
  const { status, lastError } = useConnectionStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [copiedError, setCopiedError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState('');
  const usesCache = cache?.status === 'stale';
  const isConnected = status === 'connected';
  const linkOutline = isConnected
    ? 'M10 7H8a5 5 0 0 0 0 10h2 M14 7h2a5 5 0 0 1 0 10h-2'
    : 'M9 8.5H7.5a3.5 3.5 0 0 0 0 7H9 M15 8.5h1.5a3.5 3.5 0 0 1 0 7H15';
  const statusLabel = t(`connection.${status}`);
  const cacheStatus = cache ? t(`connection.cache.${cache.status}`) : null;
  const description = usesCache ? `${statusLabel} · ${cacheStatus}` : statusLabel;
  const errorDetails = [lastError, cache?.lastError].filter(Boolean).join('\n\n');

  async function copyErrorDetails() {
    if (!errorDetails || !dialog.current) return;
    setCopyError('');
    try {
      await copyToClipboard(errorDetails, dialog.current);
      setCopiedError(errorDetails);
    } catch (error) {
      setCopiedError(null);
      setCopyError(String(error));
    }
  }

  return (
    <>
      <button
        type="button"
        className="connection-indicator"
        data-state={status}
        title={description}
        aria-label={t('connection.title')}
        aria-description={description}
        aria-haspopup="dialog"
        onClick={() => {
          setCopiedError(null);
          setCopyError('');
          dialog.current?.showModal();
        }}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="12" fill="currentColor" />
          <g fill="none" stroke="var(--connection-fg)" strokeWidth="2" strokeLinecap="round">
            <path d={linkOutline} />
            {isConnected && <path d="M8 12h8" />}
            {status === 'failed' && <path d="M10.5 10.5l3 3 M13.5 10.5l-3 3" />}
          </g>
          {status === 'connecting' && <circle cx="12" cy="12" r="1.4" fill="var(--connection-fg)" />}
        </svg>
      </button>
      <dialog ref={dialog} className="connection-dialog" aria-labelledby={titleId}>
        <h2 id={titleId}>{t('connection.title')}</h2>
        <div className="connection-dialog-content">
          <p role="status">{statusLabel}</p>
          {lastError && (
            <>
              <h3>{t('connection.lastError')}</h3>
              <pre>{lastError}</pre>
            </>
          )}
          {cacheStatus && (
            <>
              <h3>{t('connection.cache.title')}</h3>
              <p>{cacheStatus}</p>
              {cache?.lastError && <pre>{cache.lastError}</pre>}
            </>
          )}
          {copyError && <pre role="alert">{copyError}</pre>}
        </div>
        <footer>
          {errorDetails && (
            <button type="button" onClick={() => { void copyErrorDetails(); }}>
              {t(copiedError === errorDetails ? 'common.copySuccess' : 'connection.copyError')}
            </button>
          )}
          <button type="button" onClick={() => dialog.current?.close()}>{t('common.close')}</button>
        </footer>
      </dialog>
    </>
  );
}
