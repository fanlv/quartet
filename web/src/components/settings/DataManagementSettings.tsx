import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cleanStorage, loadStorage, refreshStorage } from '../../api/storage';
import { useAuthPrincipal } from '../../auth';
import type { StorageCleanupResult, StorageHistoryTarget, StorageItem, StorageOverview } from '../../types/storage';
import { formatBytes } from '../../utils/bytes';
import { copyToClipboard } from '../../utils/clipboard';
import { FormDialog } from '../FormDialog';
import { RefreshButton } from '../RefreshButton';
import { StorageHistoryCleanupDialog } from './StorageHistoryCleanupDialog';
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

const historyPermissions = { tasks: 'job.manage', uploads: 'file.write', 'push-messages': 'system.manage' } as const;

export function DataManagementSettings({ onHistoryChanged }: { onHistoryChanged?: () => void }) {
  const { t, i18n } = useTranslation();
  const principal = useAuthPrincipal();
  const [report, setReport] = useState<StorageOverview>();
  const [request, setRequest] = useState({ refresh: false });
  const [loading, setLoading] = useState(true);
  const [scanError, setScanError] = useState('');
  const [cleanupError, setCleanupError] = useState('');
  const [cleanupResults, setCleanupResults] = useState<StorageCleanupResult[]>([]);
  const [confirmation, setConfirmation] = useState<StorageItem[]>([]);
  const [historyTarget, setHistoryTarget] = useState<StorageHistoryTarget>();
  const [cleaning, setCleaning] = useState(false);
  const cleanupRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let poll: number | undefined;
    const load = async (refresh = false) => {
      let delay = 60_000;
      try {
        const next = await (refresh ? refreshStorage : loadStorage)(controller.signal);
        if (controller.signal.aborted) return;
        setReport(next);
        setScanError('');
        // Older servers scan on GET, so only poll a server with a cached inventory.
        if (next.refreshing === undefined) return;
        delay = next.refreshing ? 2000 : 60_000;
      } catch (error) {
        if (controller.signal.aborted) return;
        setScanError(String(error));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
      const schedule = () => {
        poll = window.setTimeout(() => {
          if (document.hidden) schedule();
          else void load();
        }, delay);
      };
      schedule();
    };
    void load(request.refresh);
    return () => {
      controller.abort();
      window.clearTimeout(poll);
    };
  }, [request]);

  useEffect(() => () => cleanupRequest.current?.abort(), []);

  const locale = i18n.resolvedLanguage || i18n.language;
  const bytes = (value: number) => formatBytes(value, locale);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const itemTitle = (item: Pick<StorageItem, 'id' | 'name'>) => {
    if (item.id.startsWith('agent-')) return t(`${key}.agent`, { name: item.name || item.id.slice(10) });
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
  const hasCachedSizes = managed.some((item) => item.cachedAt);
  const isLowerBound = !hasCachedSizes && managed.some((item) => item.error);
  const hasMeasurements = report && (report.scannedAt || report.refreshing === undefined);
  const isRefreshing = Boolean(report?.refreshing && !scanError);

  const reload = (refresh = false) => {
    setLoading(true);
    setRequest({ refresh });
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
        reload();
      }
    }
  };

  const renderItem = (item: StorageItem) => {
    const title = itemTitle(item);
    const description = t(`${key}.items.${item.id}.description`, { defaultValue: '' });
    const target = item.id === 'tasks' || item.id === 'uploads' || item.id === 'push-messages' ? item.id : null;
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
          {item.cachedAt && <p>{t(`${key}.cachedSize`, { date: date.format(new Date(item.cachedAt)) })}</p>}
          {item.error && <details className="data-storage-error">
            <summary>{t(`${key}.scanDetails`)}</summary>
            <pre>{item.error}</pre>
          </details>}
        </div>
        <div className="data-storage-item-actions">
          <span className="data-storage-size">
            {item.pathOnly ? t(`${key}.pathOnly`) : item.missing ? t(`${key}.missing`) : item.bytes === null
              ? t(`${key}.unavailable`) : `${item.error && !item.cachedAt ? '≥ ' : ''}${bytes(item.bytes)}`}
          </span>
          {(item.cleanupBytes ?? 0) > 0 && (
            <button type="button" className="settings-btn settings-btn-danger" aria-label={t(`${key}.cleanItem`, { name: title })}
              disabled={loading || cleaning} onClick={() => setConfirmation([item])}>
              {t(`${key}.clean`)}
            </button>
          )}
          {target && report?.agents && principal?.permissions.includes(historyPermissions[target]) && (
            <button type="button" className="settings-btn settings-btn-danger" aria-label={t(`${key}.history.${target}.title`)}
              disabled={loading || cleaning} onClick={() => setHistoryTarget(target)}>
              {t(`${key}.history.action`)}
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
          <RefreshButton
            label={t(loading ? 'common.loading' : `${key}.refresh`)}
            showLabel
            loading={loading || isRefreshing}
            disabled={loading || isRefreshing || cleaning}
            onClick={() => reload(report?.refreshing !== undefined)}
          />
        </div>
        {report?.scannedAt && <p className="data-storage-note">{t(`${key}.lastScan`, { date: date.format(new Date(report.scannedAt)) })}</p>}
        {isRefreshing && <p className="data-storage-note" role="status">{t(`${key}.refreshing`)}</p>}
        {report?.root && (
          <div className="data-storage-root">
            <strong>{t(`${key}.localFiles`)}</strong>
            <StoragePath key={report.root} path={report.root} />
          </div>
        )}
        {hasMeasurements && <>
          <div className="data-storage-overview">
            <dl>
              <div><dt>{t(`${key}.measured`)}</dt><dd>{isLowerBound ? '≥ ' : ''}{bytes(totalBytes)}</dd></div>
              <div><dt>{t(`${key}.reclaimable`)}</dt><dd>{bytes(cleanupBytes)}</dd></div>
            </dl>
            <button type="button" className="settings-btn settings-btn-danger" disabled={loading || cleaning || !cleanupItems.length}
              onClick={() => setConfirmation(cleanupItems)}>
              {t(`${key}.quickClean`)}
            </button>
          </div>
          <p className="data-storage-note">{t(`${key}.measurement`)}</p>
          {hasCachedSizes && <p className="data-storage-note">{t(`${key}.cachedTotal`)}</p>}
        </>}
        {report?.error && <pre className="data-storage-error" role="alert">{report.error}</pre>}
        {scanError && <pre className="data-storage-error" role="alert">{scanError}</pre>}
        {cleanupError && <pre className="data-storage-error" role="alert">{cleanupError}</pre>}
        {cleanupResults.length > 0 && <div className="data-storage-feedback">
          <p role="status">{t(`${key}.cleaned`, { size: bytes(removedBytes) })}</p>
          {cleanupResults.filter((result) => result.error).map((result) => (
            <pre className="data-storage-error" role="alert" key={result.id}>{itemTitle(result)}{'\n'}{result.error}</pre>
          ))}
        </div>}
      </section>
      {hasMeasurements && <>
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
        <FormDialog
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
          <p className="form-dialog-message">{t(`${key}.confirmMessage`)}</p>
          <ul className="data-storage-confirm-items">
            {confirmation.map((item) => (
              <li key={item.id}><span>{itemTitle(item)}</span><span>{bytes(item.cleanupBytes ?? 0)}</span></li>
            ))}
          </ul>
        </FormDialog>
      )}
      {historyTarget && (
        <StorageHistoryCleanupDialog
          key={historyTarget}
          target={historyTarget}
          agents={report?.agents ?? []}
          onClose={() => setHistoryTarget(undefined)}
          onApplied={() => {
            reload();
            if (historyTarget !== 'uploads') onHistoryChanged?.();
          }}
        />
      )}
    </div>
  );
}
