import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { TimerIcon } from '../TimerPresentation';
import './StorageHistoryCalendar.css';

const copy = 'settings.storage.history.calendar';

function utcDate(year: number, month: number, day: number) {
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  return date;
}

function shiftMonth(date: Date, offset: number) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + offset;
  const lastDay = utcDate(year, month + 1, 0).getUTCDate();
  return utcDate(year, month, Math.min(date.getUTCDate(), lastDay));
}

function dateKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function supportedDate(date: Date) {
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999;
}

function localToday() {
  const now = new Date();
  return utcDate(now.getFullYear(), now.getMonth(), now.getDate());
}

export function StorageHistoryCalendar({ id, value, onSelect }: {
  id: string;
  value: string;
  onSelect: (date: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language;
  const weekStart = locale.startsWith('zh') ? 1 : 0;
  const [today] = useState(localToday);
  const [cursor, setCursor] = useState(() => value ? new Date(`${value}T00:00:00Z`) : today);
  const [choosingMonth, setChoosingMonth] = useState(false);
  const dayButton = useRef<HTMLButtonElement>(null);
  const focusDay = useRef(true);

  useLayoutEffect(() => {
    if (focusDay.current && dayButton.current) {
      dayButton.current.focus();
      focusDay.current = false;
    }
  }, [cursor, choosingMonth]);

  const year = cursor.getUTCFullYear();
  const month = cursor.getUTCMonth();
  const todayKey = dateKey(today);
  const cursorKey = dateKey(cursor);
  const offset = (utcDate(year, month, 1).getUTCDay() - weekStart + 7) % 7;
  const dateFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, {
    calendar: 'gregory', timeZone: 'UTC', ...options,
  });
  const heading = dateFormat(choosingMonth ? { year: 'numeric' } : { year: 'numeric', month: 'long' }).format(cursor);
  const weekdayShort = dateFormat({ weekday: 'short' });
  const weekdayLong = dateFormat({ weekday: 'long' });
  const fullDate = dateFormat({ dateStyle: 'full' });
  const monthShort = dateFormat({ month: 'short' });
  const monthLong = dateFormat({ month: 'long' });
  const previous = shiftMonth(cursor, choosingMonth ? -12 : -1);
  const next = shiftMonth(cursor, choosingMonth ? 12 : 1);

  function handleDayKey(event: KeyboardEvent<HTMLButtonElement>, date: Date) {
    const shiftDay = (days: number) => utcDate(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days);
    const weekday = (date.getUTCDay() - weekStart + 7) % 7;
    let destination: Date;
    switch (event.key) {
      case 'ArrowLeft': destination = shiftDay(-1); break;
      case 'ArrowRight': destination = shiftDay(1); break;
      case 'ArrowUp': destination = shiftDay(-7); break;
      case 'ArrowDown': destination = shiftDay(7); break;
      case 'Home': destination = shiftDay(-weekday); break;
      case 'End': destination = shiftDay(6 - weekday); break;
      case 'PageUp': destination = shiftMonth(date, event.shiftKey ? -12 : -1); break;
      case 'PageDown': destination = shiftMonth(date, event.shiftKey ? 12 : 1); break;
      default: return;
    }
    event.preventDefault();
    if (supportedDate(destination)) {
      focusDay.current = true;
      setCursor(destination);
    }
  }

  return (
    <section id={id} className="storage-history-calendar" aria-label={t(`${copy}.chooseDate`)}>
      <div className="storage-calendar-header">
        <button type="button" className="storage-calendar-heading" aria-expanded={choosingMonth}
          aria-label={`${t(`${copy}.${choosingMonth ? 'showDays' : 'chooseMonth'}`)}, ${heading}`}
          onClick={() => setChoosingMonth((visible) => !visible)}>
          <span aria-live="polite">{heading}</span>
          <TimerIcon name="chevron" className="timer-icon storage-calendar-down" />
        </button>
        <div className="storage-calendar-nav">
          <button type="button" aria-label={t(`${copy}.${choosingMonth ? 'previousYear' : 'previousMonth'}`)}
            disabled={!supportedDate(previous)} onClick={() => setCursor(previous)}>
            <TimerIcon name="chevron" className="timer-icon storage-calendar-back" />
          </button>
          <button type="button" aria-label={t(`${copy}.${choosingMonth ? 'nextYear' : 'nextMonth'}`)}
            disabled={!supportedDate(next)} onClick={() => setCursor(next)}>
            <TimerIcon name="chevron" />
          </button>
        </div>
      </div>
      {choosingMonth ? <div className="storage-calendar-months">
        {Array.from({ length: 12 }, (_, index) => {
          const date = utcDate(year, index, 1);
          return <button key={index} type="button" className="storage-calendar-month" aria-pressed={index === month}
            aria-label={monthLong.format(date)} onClick={() => {
              focusDay.current = true;
              setCursor(shiftMonth(cursor, index - month));
              setChoosingMonth(false);
            }}>{monthShort.format(date)}</button>;
        })}
      </div> : <table className="storage-calendar-grid" role="grid" aria-label={heading}>
        <thead>
          <tr>{Array.from({ length: 7 }, (_, column) => {
            const date = utcDate(2024, 0, 7 + weekStart + column);
            return <th key={column} scope="col" aria-label={weekdayLong.format(date)}>{weekdayShort.format(date)}</th>;
          })}</tr>
        </thead>
        <tbody>
          {Array.from({ length: 6 }, (_, row) => <tr key={row}>
            {Array.from({ length: 7 }, (_, column) => {
              const date = utcDate(year, month, row * 7 + column - offset + 1);
              if (!supportedDate(date)) return <td key={column} />;
              const key = dateKey(date);
              const active = key === cursorKey;
              const selected = key === value;
              return <td key={column} aria-selected={selected}>
                <button type="button" className="storage-calendar-day" data-date={key}
                  data-outside={date.getUTCMonth() !== month || undefined}
                  aria-current={key === todayKey ? 'date' : undefined} aria-label={fullDate.format(date)}
                  ref={active ? dayButton : undefined} tabIndex={active ? 0 : -1}
                  onKeyDown={(event) => handleDayKey(event, date)} onClick={() => onSelect(key)}>
                  <span>{date.getUTCDate()}</span>
                </button>
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>}
      <div className="storage-calendar-footer">
        <button type="button" disabled={!value} onClick={() => onSelect('')}>{t(`${copy}.clear`)}</button>
        <button type="button" onClick={() => onSelect(todayKey)}>{t(`${copy}.today`)}</button>
      </div>
    </section>
  );
}
