import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cleanStorageHistory, previewStorageHistory } from '../../api/storage';
import type {
  StorageCleanupWorkspace, StorageHistoryCleanupResult, StorageHistoryFilter, StorageHistoryPreview, StorageHistoryTarget,
} from '../../types/storage';
import { formatBytes } from '../../utils/bytes';
import { TimerDialog } from '../TimerDialog';
import { TimerIcon } from '../TimerPresentation';
import { StorageHistoryCalendar } from './StorageHistoryCalendar';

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
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [review, setReview] = useState<{ filter: StorageHistoryFilter; preview: StorageHistoryPreview }>();
  const [result, setResult] = useState<StorageHistoryCleanupResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dateFieldId = useId();
  const dateButton = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const isTasks = target === 'tasks';
  const locale = i18n.resolvedLanguage || i18n.language;
  const date = review?.filter.beforeDate ?? beforeDate;
  const dateLabel = date && new Intl.DateTimeFormat(locale, {
    calendar: 'gregory', timeZone: 'UTC', dateStyle: 'medium',
  }).format(new Date(`${date}T00:00:00Z`));
  const reviewWorkspaceId = review?.filter.workspaceId;
  const workspaceTitle = reviewWorkspaceId
    ? workspaces.find((workspace) => workspace.id === reviewWorkspaceId)?.title || reviewWorkspaceId
    : t(`${key}.allWorkspaces`);
  const preview = review?.preview;

  const closeCalendar = () => {
    setCalendarOpen(false);
    dateButton.current?.focus({ preventScroll: true });
  };

  const submit = async () => {
    if (result) {
      onClose();
      return;
    }
    if (!beforeDate || request.current || preview?.count === 0) return;
    setCalendarOpen(false);
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      if (review) {
        const next = await cleanStorageHistory(review.filter, review.preview.snapshot, controller.signal);
        if (controller.signal.aborted) return;
        setResult(next);
        onApplied();
      } else {
        const filter: StorageHistoryFilter = { target, beforeDate, ...(isTasks && workspaceId && { workspaceId }) };
        const next = await previewStorageHistory(filter, controller.signal);
        if (!controller.signal.aborted) setReview({ filter, preview: next });
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError(String(cause));
      setReview(undefined);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const count = result?.removedCount ?? preview?.count ?? 0;
  const size = result?.removedBytes ?? preview?.bytes ?? 0;
  const skipped = result?.skippedCount ?? preview?.skippedCount ?? 0;
  return (
    <TimerDialog
      title={t(`${key}.${target}.title`)}
      busy={busy}
      compact
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={<>
        {!result && !review && <button type="button" className="timer-button" disabled={busy} onClick={onClose}>
          {t('common.cancel')}
        </button>}
        {review && !result && <button type="button" className="timer-button" disabled={busy} onClick={() => setReview(undefined)}>
          {t(`${key}.back`)}
        </button>}
        {(result || preview?.count !== 0) && <button type="submit" className={`timer-button ${review && !result ? 'timer-button-destructive' : 'timer-button-primary'}`}
          disabled={busy || !beforeDate}>
          {result ? t(`${key}.done`) : review ? t(busy ? 'settings.storage.cleaning' : `${key}.confirm`)
            : t(`${key}.${busy ? 'previewing' : 'preview'}`)}
        </button>}
      </>}
    >
      <div className="storage-history-content">
        {error && <pre className="data-storage-error" role="alert">{error}</pre>}
        {result || review ? <>
          {!result && review && <div className="storage-history-scope">
            <p>{t(`${key}.cutoff`, { date: dateLabel })}</p>
            {isTasks && <p className="timer-dialog-message">{t('settings.storage.workspace', { name: workspaceTitle })}</p>}
          </div>}
          <div role="status">
            {result || count > 0 ? <dl className="storage-history-metrics">
              <div>
                <dt>{t(`${key}.${target}.${result ? 'removed' : 'matches'}`)}</dt>
                <dd>{count.toLocaleString(locale)}</dd>
              </div>
              <div>
                <dt>{t(`${key}.${result ? 'freedSpace' : 'estimatedSpace'}`)}</dt>
                <dd>{formatBytes(size, locale)}</dd>
              </div>
            </dl> : <p className="timer-dialog-message">{t(`${key}.empty`)}</p>}
          </div>
          {!result && count > 0 && <p className="timer-dialog-message">{t(`${key}.${target}.effect`)}</p>}
          {result?.error && <pre className="data-storage-error" role="alert">{result.error}</pre>}
        </> : <>
          <div className="timer-picker-fields storage-history-fields" data-workspace={isTasks} onKeyDown={(event) => {
            if (event.key === 'Escape' && calendarOpen) {
              event.preventDefault();
              closeCalendar();
            }
          }}>
            {isTasks && <label className="timer-picker-field">{t(`${key}.workspace`)}
              <select className="timer-control" disabled={busy} value={workspaceId}
                onChange={(event) => setWorkspaceId(event.target.value)}>
                <option value="">{t(`${key}.allWorkspaces`)}</option>
                {workspaces.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.title || workspace.id}</option>)}
              </select>
            </label>}
            <div className="timer-picker-field">
              <span id={`${dateFieldId}-label`}>{t(`${key}.beforeDate`)}</span>
              <button type="button" className="timer-control storage-history-date-trigger" ref={dateButton} disabled={busy}
                aria-expanded={calendarOpen} aria-controls={calendarOpen ? `${dateFieldId}-calendar` : undefined}
                aria-labelledby={`${dateFieldId}-label ${dateFieldId}-value`} aria-describedby={`${dateFieldId}-hint`}
                onClick={() => setCalendarOpen((open) => !open)}>
                <span className="storage-history-date-value" id={`${dateFieldId}-value`} data-placeholder={!beforeDate || undefined}>
                  {dateLabel || t(`${key}.calendar.chooseDate`)}
                </span>
                <TimerIcon name="calendar" />
              </button>
            </div>
            {calendarOpen && <StorageHistoryCalendar id={`${dateFieldId}-calendar`} value={beforeDate} onSelect={(date) => {
              setBeforeDate(date);
              closeCalendar();
            }} />}
          </div>
          <p id={`${dateFieldId}-hint`} className="timer-dialog-message">{t(`${key}.${target}.dateRule`)}</p>
        </>}
        {skipped > 0 && <p className="timer-dialog-message">{t(`${key}.${target}.skipped`, { count: skipped })}</p>}
      </div>
    </TimerDialog>
  );
}
