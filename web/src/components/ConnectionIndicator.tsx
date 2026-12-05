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
  const isConnecting = status === 'connecting';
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
        <svg width="20" height="20" viewBox={isConnected ? '0 0 1024 1024' : '0 0 24 24'} aria-hidden="true">
          {isConnected ? (
            <path
              fill="currentColor"
              d="M512 0C226.742857 0 0 226.742857 0 512s226.742857 512 512 512 512-226.742857 512-512-226.742857-512-512-512z
                M416.914286 694.857143H321.828571C212.114286 694.857143 124.342857 607.085714 124.342857 512
                c0-102.4 87.771429-182.857143 197.485714-182.857143h87.771429c21.942857 0 51.2 21.942857 51.2 36.571429
                0 21.942857-14.628571 43.885714-43.885714 43.885714H321.828571c-51.2 0-95.085714 43.885714-95.085714 95.085714
                s43.885714 95.085714 95.085714 95.085715h95.085715c21.942857 0 43.885714 29.257143 43.885714 51.2
                s-14.628571 43.885714-43.885714 43.885714z
                M512 577.828571c-36.571429 0-65.828571-29.257143-65.828571-65.828571s29.257143-65.828571 65.828571-65.828571
                65.828571 29.257143 65.828571 65.828571-29.257143 65.828571-65.828571 65.828571z
                m190.171429 117.028572H607.085714c-21.942857 0-43.885714-14.628571-43.885714-36.571429
                s14.628571-43.885714 43.885714-43.885714h95.085715c51.2 0 95.085714-43.885714 95.085714-95.085714
                s-43.885714-95.085714-95.085714-95.085715H607.085714c-21.942857 0-43.885714-21.942857-43.885714-43.885714
                s14.628571-43.885714 43.885714-43.885714h95.085715c109.714286 0 197.485714 80.457143 197.485714 182.857143
                s-87.771429 175.542857-197.485714 175.542857z"
            />
          ) : (
            <>
              <circle cx="12" cy="12" r="12" fill="currentColor" />
              <g fill="none" stroke="var(--connection-fg)" strokeWidth="2" strokeLinecap="round">
                <path
                  d="M9 8.5H7.5a3.5 3.5 0 0 0 0 7H9"
                  className={isConnecting ? 'connection-indicator-link connection-indicator-link-left' : undefined}
                />
                <path
                  d="M15 8.5h1.5a3.5 3.5 0 0 1 0 7H15"
                  className={isConnecting ? 'connection-indicator-link' : undefined}
                />
                {status === 'failed' && <path d="M10.5 10.5l3 3 M13.5 10.5l-3 3" />}
              </g>
              {isConnecting && (
                <rect className="connection-indicator-connector" x="9.5" y="11" width="5" height="2" rx="1" fill="var(--connection-fg)" />
              )}
            </>
          )}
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
