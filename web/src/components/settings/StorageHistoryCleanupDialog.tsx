import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cleanStorageHistory, previewStorageHistory } from '../../api/storage';
import type {
  StorageCleanupAgent, StorageHistoryCleanupResult, StorageHistoryFilter, StorageHistoryPreview, StorageHistoryTarget,
} from '../../types/storage';
import { formatBytes } from '../../utils/bytes';
import { FormDialog } from '../FormDialog';
import { TimerIcon } from '../TimerPresentation';
import { StorageHistoryCalendar } from './StorageHistoryCalendar';

const key = 'settings.storage.history';

export function StorageHistoryCleanupDialog({ target, agents, onClose, onApplied }: {
  target: StorageHistoryTarget;
  agents: StorageCleanupAgent[];
  onClose: () => void;
  onApplied: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [agentId, setAgentId] = useState('');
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
  const reviewAgentId = review?.filter.agentId;
  const agentTitle = reviewAgentId
    ? agents.find((agent) => agent.id === reviewAgentId)?.title || reviewAgentId
    : t(`${key}.allAgents`);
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
        const filter: StorageHistoryFilter = { target, beforeDate, ...(isTasks && agentId && { agentId }) };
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
    <FormDialog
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
            {isTasks && <p className="form-dialog-message">{t('settings.storage.agent', { name: agentTitle })}</p>}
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
            </dl> : <p className="form-dialog-message">{t(`${key}.empty`)}</p>}
          </div>
          {!result && count > 0 && <p className="form-dialog-message">{t(`${key}.${target}.effect`)}</p>}
          {result?.error && <pre className="data-storage-error" role="alert">{result.error}</pre>}
        </> : <>
          <div className="form-picker-fields storage-history-fields" data-agent={isTasks} onKeyDown={(event) => {
            if (event.key === 'Escape' && calendarOpen) {
              event.preventDefault();
              closeCalendar();
            }
          }}>
            {isTasks && <label className="form-picker-field">{t(`${key}.agent`)}
              <select className="form-control" disabled={busy} value={agentId}
                onChange={(event) => setAgentId(event.target.value)}>
                <option value="">{t(`${key}.allAgents`)}</option>
                {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.title || agent.id}</option>)}
              </select>
            </label>}
            <div className="form-picker-field">
              <span id={`${dateFieldId}-label`}>{t(`${key}.beforeDate`)}</span>
              <button type="button" className="form-control storage-history-date-trigger" ref={dateButton} disabled={busy}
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
          <p id={`${dateFieldId}-hint`} className="form-dialog-message">{t(`${key}.${target}.dateRule`)}</p>
        </>}
        {skipped > 0 && <p className="form-dialog-message">{t(`${key}.${target}.skipped`, { count: skipped })}</p>}
      </div>
    </FormDialog>
  );
}
