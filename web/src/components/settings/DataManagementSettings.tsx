import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cleanStorage, loadStorage } from '../../api/storage';
import type { StorageCleanupResult, StorageItem, StorageOverview } from '../../types/storage';
import { formatBytes } from '../../utils/bytes';
import { copyToClipboard } from '../../utils/clipboard';
import { TimerDialog } from '../TimerDialog';
import './DataManagementSettings.css';

const key = 'settings.storage';

function StoragePath({ path }: { path: string }) {
  const { t } = useTranslation();
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  const copy = async () => {
    try {
      await copyToClipboard(path);
      setFailed(false);
      setMessage(t('common.copySuccess'));
    } catch (error) {
      setFailed(true);
      setMessage(String(error));
    }
  };

  return (
    <div className="data-storage-path">
      <code>{path}</code>
      <button type="button" className="data-storage-copy" onClick={() => void copy()}>{t('common.copyPath')}</button>
      {message && <span className={failed ? 'data-storage-error' : undefined} role={failed ? 'alert' : 'status'}>{message}</span>}
    </div>
  );
}

export function DataManagementSettings() {
  const { t, i18n } = useTranslation();
  const [report, setReport] = useState<StorageOverview>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState('');
  const [cleanupError, setCleanupError] = useState('');
  const [cleanupResults, setCleanupResults] = useState<StorageCleanupResult[]>([]);
  const [confirmation, setConfirmation] = useState<StorageItem[]>([]);
  const [cleaning, setCleaning] = useState(false);
  const cleanupRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setScanError('');
    void loadStorage(controller.signal).then((next) => {
      if (!controller.signal.aborted) setReport(next);
    }).catch((error) => {
      if (!controller.signal.aborted) setScanError(String(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [revision]);

  useEffect(() => () => cleanupRequest.current?.abort(), []);

  const bytes = (value: number) => formatBytes(value, i18n.resolvedLanguage || i18n.language);
  const itemTitle = (item: Pick<StorageItem, 'id' | 'name'>) => {
    if (item.id.startsWith('workspace-')) return t(`${key}.workspace`, { name: item.name || item.id.slice(10) });
    if (item.name) return item.name;
    const id = item.id.startsWith('skills-') ? 'skills' : item.id;
    return t(`${key}.items.${id}.name`, { defaultValue: item.id });
  };
  const managed = report?.items.filter((item) => item.kind === 'quartet') ?? [];
  const dependencies = report?.items.filter((item) => item.kind === 'dependency') ?? [];
  const cleanupItems = managed.filter((item) => (item.cleanupBytes ?? 0) > 0);
  const totalBytes = managed.reduce((total, item) => total + (item.bytes ?? 0), 0);
  const cleanupBytes = cleanupItems.reduce((total, item) => total + (item.cleanupBytes ?? 0), 0);
  const removedBytes = cleanupResults.reduce((total, result) => total + result.removedBytes, 0);
  const incompleteSize = managed.some((item) => item.error);

  const refresh = () => {
    setLoading(true);
    setRevision((current) => current + 1);
  };

  const runCleanup = async () => {
    if (cleanupRequest.current || !confirmation.length) return;
    const controller = new AbortController();
    cleanupRequest.current = controller;
    setCleaning(true);
    setCleanupError('');
    setCleanupResults([]);
    try {
      const { results } = await cleanStorage(confirmation.map((item) => item.id), controller.signal);
      if (!controller.signal.aborted) setCleanupResults(results);
    } catch (error) {
      if (!controller.signal.aborted) setCleanupError(String(error));
    } finally {
      cleanupRequest.current = null;
      if (!controller.signal.aborted) {
        setCleaning(false);
        setConfirmation([]);
        refresh();
      }
    }
  };

  const renderItem = (item: StorageItem) => {
    const title = itemTitle(item);
    const description = t(`${key}.items.${item.id}.description`, { defaultValue: '' });
    return (
      <li className="data-storage-item" key={item.id} data-storage-id={item.id}>
        <div>
          <h4>{title}</h4>
          {description && <p>{description}</p>}
          {item.path && <StoragePath key={item.path} path={item.path} />}
          {item.resolvedPath && <div className="data-storage-resolved">
            <span>{t(`${key}.resolvedPath`)}</span>
            <StoragePath key={item.resolvedPath} path={item.resolvedPath} />
          </div>}
          {!item.path && item.id === 'backend-log' && <p>{t(`${key}.standardOutput`)}</p>}
          {item.error && <details className="data-storage-error">
            <summary>{t(`${key}.scanDetails`)}</summary>
            <pre>{item.error}</pre>
          </details>}
        </div>
        <div className="data-storage-item-actions">
          <span className="data-storage-size">
            {item.missing ? t(`${key}.missing`) : item.bytes === null ? t(`${key}.unavailable`) : `${item.error ? '≥ ' : ''}${bytes(item.bytes)}`}
          </span>
          {(item.cleanupBytes ?? 0) > 0 && (
            <button type="button" className="settings-btn settings-btn-danger" aria-label={t(`${key}.cleanItem`, { name: title })}
              disabled={loading || cleaning} onClick={() => setConfirmation([item])}>
              {t(`${key}.clean`)}
            </button>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="data-management" aria-busy={loading || cleaning}>
      <section className="settings-section data-storage-summary">
        <div className="data-storage-heading">
          <h3 className="settings-section-title">{t(`${key}.overview`)}</h3>
          <button type="button" className="settings-btn settings-btn-secondary" disabled={loading || cleaning} onClick={refresh}>
            {t(loading ? 'common.loading' : `${key}.refresh`)}
          </button>
        </div>
        {report && <>
          <div className="data-storage-root">
            <strong>{t(`${key}.localFiles`)}</strong>
            <StoragePath key={report.root} path={report.root} />
          </div>
          <div className="data-storage-overview">
            <dl>
              <div><dt>{t(`${key}.measured`)}</dt><dd>{incompleteSize ? '≥ ' : ''}{bytes(totalBytes)}</dd></div>
              <div><dt>{t(`${key}.reclaimable`)}</dt><dd>{bytes(cleanupBytes)}</dd></div>
            </dl>
            <button type="button" className="settings-btn settings-btn-danger" disabled={loading || cleaning || !cleanupItems.length}
              onClick={() => setConfirmation(cleanupItems)}>
              {t(`${key}.quickClean`)}
            </button>
          </div>
          <p className="data-storage-note">{t(`${key}.measurement`)}</p>
        </>}
        {scanError && <pre className="data-storage-error" role="alert">{scanError}</pre>}
        {cleanupError && <pre className="data-storage-error" role="alert">{cleanupError}</pre>}
        {cleanupResults.length > 0 && <div className="data-storage-feedback">
          <p role="status">{t(`${key}.cleaned`, { size: bytes(removedBytes) })}</p>
          {cleanupResults.filter((result) => result.error).map((result) => (
            <pre className="data-storage-error" role="alert" key={result.id}>{itemTitle(result)}{'\n'}{result.error}</pre>
          ))}
        </div>}
      </section>
      {report && <>
        <section className="settings-section data-storage-section">
          <h3 className="settings-section-title">{t(`${key}.managed`)}</h3>
          <ul>{managed.map(renderItem)}</ul>
        </section>
        {dependencies.length > 0 && <section className="settings-section data-storage-section">
          <h3 className="settings-section-title">{t(`${key}.dependencies`)}</h3>
          <ul>{dependencies.map(renderItem)}</ul>
        </section>}
      </>}
      {confirmation.length > 0 && (
        <TimerDialog
          title={t(`${key}.confirmTitle`)}
          busy={cleaning}
          compact
          onClose={() => setConfirmation([])}
          onSubmit={(event) => { event.preventDefault(); void runCleanup(); }}
          actions={<>
            <button type="button" className="timer-button" disabled={cleaning} onClick={() => setConfirmation([])}>{t('common.cancel')}</button>
            <button type="submit" className="timer-button timer-button-destructive" disabled={cleaning}>
              {t(cleaning ? `${key}.cleaning` : `${key}.clean`)}
            </button>
          </>}
        >
          <p className="timer-dialog-message">{t(`${key}.confirmMessage`)}</p>
          <ul className="data-storage-confirm-items">
            {confirmation.map((item) => (
              <li key={item.id}><span>{itemTitle(item)}</span><span>{bytes(item.cleanupBytes ?? 0)}</span></li>
            ))}
          </ul>
        </TimerDialog>
      )}
    </div>
  );
}
