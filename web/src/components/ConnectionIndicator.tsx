import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import type { JobListCache } from '../hooks/useJobList';
import { copyToClipboard } from '../utils/clipboard';
import './ConnectionIndicator.css';

export function ConnectionIndicator({ cache }: { cache?: JobListCache }) {
  const { t } = useTranslation();
  const { connected, lastError } = useConnectionStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [copiedError, setCopiedError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState('');
  const usesCache = cache?.status === 'stale';
  const status = t(connected ? 'connection.connected' : 'connection.reconnecting');
  const cacheStatus = cache ? t(`connection.cache.${cache.status}`) : null;
  const description = usesCache ? `${status} · ${cacheStatus}` : status;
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
        data-state={usesCache ? 'cached' : connected ? 'connected' : 'reconnecting'}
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
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {usesCache ? (
            <>
              <ellipse cx="12" cy="5" rx="8" ry="3" />
              <path d="M4 5v14a8 3 0 0 0 16 0V5M4 12a8 3 0 0 0 16 0" />
            </>
          ) : connected ? (
            <path d="M2.5 8.5a15.5 15.5 0 0 1 19 0M6 12a9.5 9.5 0 0 1 12 0M9.5 15.5a4 4 0 0 1 5 0M12 19h.01" />
          ) : (
            <path d="M3 3l18 18M17 6a15.5 15.5 0 0 1 4.5 2.5M2.5 8.5a15.5 15.5 0 0 1 3.4-2M6 12a9.5 9.5 0 0 1 3.9-1.9M9.5 15.5a4 4 0 0 1 5 0M12 19h.01" />
          )}
        </svg>
      </button>
      <dialog ref={dialog} className="connection-dialog" aria-labelledby={titleId}>
        <h2 id={titleId}>{t('connection.title')}</h2>
        <div className="connection-dialog-content">
          <p role="status">{status}</p>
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
