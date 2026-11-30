import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { copyToClipboard } from '../utils/clipboard';
import './ConnectionIndicator.css';

export function ConnectionIndicator() {
  const { t } = useTranslation();
  const { connected, lastError } = useConnectionStatus();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [copiedError, setCopiedError] = useState<string | null>(null);
  const [copyError, setCopyError] = useState('');
  const status = t(connected ? 'connection.connected' : 'connection.reconnecting');

  async function copyErrorDetails() {
    if (!lastError || !dialog.current) return;
    setCopyError('');
    try {
      await copyToClipboard(lastError, dialog.current);
      setCopiedError(lastError);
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
        aria-label={t('connection.title')}
        aria-description={status}
        aria-haspopup="dialog"
        onClick={() => {
          setCopiedError(null);
          setCopyError('');
          dialog.current?.showModal();
        }}
      >
        <span className={connected ? 'connection-dot' : 'connection-spinner'} aria-hidden="true" />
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
          {copyError && <pre role="alert">{copyError}</pre>}
        </div>
        <footer>
          {lastError && (
            <button type="button" onClick={() => { void copyErrorDetails(); }}>
              {t(copiedError === lastError ? 'common.copySuccess' : 'connection.copyError')}
            </button>
          )}
          <button type="button" onClick={() => dialog.current?.close()}>{t('common.close')}</button>
        </footer>
      </dialog>
    </>
  );
}
