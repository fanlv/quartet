import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cleanStorageHistory, previewStorageHistory } from '../../api/storage';
import type {
  StorageCleanupWorkspace, StorageHistoryCleanupResult, StorageHistoryFilter, StorageHistoryPreview, StorageHistoryTarget,
} from '../../types/storage';
import { formatBytes } from '../../utils/bytes';
import { TimerDialog } from '../TimerDialog';

const key = 'settings.storage.history';

export function StorageHistoryCleanupDialog({ target, workspaces, onClose, onApplied }: {
  target: StorageHistoryTarget;
  workspaces: StorageCleanupWorkspace[];
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [workspaceId, setWorkspaceId] = useState('');
  const [beforeDate, setBeforeDate] = useState('');
  const [preview, setPreview] = useState<StorageHistoryPreview>();
  const [result, setResult] = useState<StorageHistoryCleanupResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const isTasks = target === 'tasks';
  const locale = i18n.resolvedLanguage || i18n.language;
  const workspaceTitle = workspaceId
    ? workspaces.find((workspace) => workspace.id === workspaceId)?.title || workspaceId
    : t(`${key}.allWorkspaces`);
  const valid = Boolean(beforeDate);

  const submit = async () => {
    if (result) {
      onClose();
      return;
    }
    if (!valid || request.current || preview?.count === 0) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    const filter: StorageHistoryFilter = { target, beforeDate, ...(isTasks && workspaceId && { workspaceId }) };
    try {
      if (preview) {
        const next = await cleanStorageHistory(filter, preview.snapshot, controller.signal);
        if (controller.signal.aborted) return;
        setResult(next);
        onApplied();
      } else {
        const next = await previewStorageHistory(filter, controller.signal);
        if (!controller.signal.aborted) setPreview(next);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(String(cause));
      setPreview(undefined);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const skipped = result?.skippedCount ?? preview?.skippedCount ?? 0;
  return (
    <TimerDialog
      title={t(`${key}.${target}.title`)}
      busy={busy}
      compact
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={<>
        {!result && <button type="button" className="timer-button" disabled={busy} onClick={onClose}>
          {t('common.cancel')}
        </button>}
        {preview && !result && <button type="button" className="timer-button" disabled={busy} onClick={() => setPreview(undefined)}>
          {t(`${key}.back`)}
        </button>}
        {preview?.count !== 0 && <button type="submit" className={`timer-button ${preview && !result ? 'timer-button-destructive' : 'timer-button-primary'}`}
          disabled={busy || !valid}>
          {result ? t(`${key}.done`) : preview ? t(busy ? 'settings.storage.cleaning' : `${key}.confirm`)
            : t(busy ? 'common.loading' : `${key}.preview`)}
        </button>}
      </>}
    >
      {error && <pre className="data-storage-error" role="alert">{error}</pre>}
      {result ? <>
        <p className="timer-dialog-message" role="status">{t(`${key}.${target}.result`, {
          count: result.removedCount, size: formatBytes(result.removedBytes, locale),
        })}</p>
        {result.error && <pre className="data-storage-error" role="alert">{result.error}</pre>}
      </> : preview ? <>
        {isTasks && <p className="timer-dialog-message"><strong>{t(`${key}.workspace`)}</strong> {workspaceTitle}</p>}
        <p className="timer-dialog-message">{t(`${key}.cutoff`, { date: beforeDate })}</p>
        <p className="timer-dialog-message" role="status">
          {preview.count > 0 ? t(`${key}.${target}.estimate`, {
            count: preview.count, size: formatBytes(preview.bytes, locale),
          }) : t(`${key}.empty`)}
        </p>
        {preview.count > 0 && <p className="timer-dialog-message">{t(`${key}.${target}.effect`)}</p>}
      </> : <>
        <div className="timer-fields">
          {isTasks && <label>{t(`${key}.workspace`)}
            <select className="timer-control" aria-label={t(`${key}.workspace`)} disabled={busy} value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}>
              <option value="">{t(`${key}.allWorkspaces`)}</option>
              {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.title || workspace.id}</option>)}
            </select>
          </label>}
          <label>{t(`${key}.beforeDate`)}
            <input type="date" className="timer-control" aria-label={t(`${key}.beforeDate`)} required disabled={busy} value={beforeDate}
              onChange={(event) => setBeforeDate(event.target.value)} />
          </label>
        </div>
        <p className="timer-dialog-message">{t(`${key}.${target}.dateRule`)}</p>
      </>}
      {skipped > 0 && <p className="timer-dialog-message">{t(`${key}.${target}.skipped`, { count: skipped })}</p>}
    </TimerDialog>
  );
}
