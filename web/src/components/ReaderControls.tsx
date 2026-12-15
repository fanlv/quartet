import { useId, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { readerLineHeights, readerMaxSize, readerMinSize, readerWidths, type ReaderPreferences } from '../hooks/useReaderPreferences';
import type { MarkdownOutlineItem } from '../utils/markdownOutline';
import './MarkdownReader.css';

const readerIcons = {
  close: 'm6 6 12 12M18 6 6 18',
  code: 'm8 6-6 6 6 6m8-12 6 6-6 6m-3-14-2 16',
  contents: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  eye: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6-10-6-10-6zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  expand: 'M9 3H3v6m12-6h6v6M3 15v6h6m6 0h6v-6',
  collapse: 'M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6',
  more: 'M5 12h.01m6.99 0h.01m6.99 0h.01',
};

export function ReaderIcon({ name }: { name: keyof typeof readerIcons }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === 'more' ? 3.5 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={readerIcons[name]} />
    </svg>
  );
}

export function ReaderOutline({ id, className, open, items, activeId, closeRef, onClose, onSelect, footer }: {
  id: string;
  className: string;
  open: boolean;
  items: MarkdownOutlineItem[];
  activeId?: string;
  closeRef: Ref<HTMLButtonElement>;
  onClose: () => void;
  onSelect: (id: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const active = list?.querySelector('[aria-current="location"]');
    if (!list?.clientHeight || !active) return;
    const row = active.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
    else if (row.top < viewport.top) list.scrollTop += row.top - viewport.top;
  }, [activeId, open, items]);

  return (
    <nav id={id} className={`reader-outline ${className}${open ? ' is-open' : ''}`} aria-label={t('pushMessages.outline')}>
      <div className="reader-outline-heading">
        <ReaderIcon name="contents" />
        <h3>{t('pushMessages.outline')}</h3>
        <button className="reader-button" type="button" ref={closeRef} onClick={onClose} aria-label={t('common.close')} title={t('common.close')}>
          <ReaderIcon name="close" />
        </button>
      </div>
      <ul ref={listRef}>
        {items.map(item => (
          <li key={item.id}>
            <button
              className="reader-button"
              type="button"
              style={{ paddingInlineStart: 12 + item.depth * 10 }}
              aria-current={activeId === item.id ? 'location' : undefined}
              onClick={() => onSelect(item.id)}
            >{item.label}</button>
          </li>
        ))}
      </ul>
      {footer}
    </nav>
  );
}

function ReadingOptions<Value extends string | number>({ label, value, options, onSelect }: {
  label: string;
  value: Value;
  options: ReadonlyArray<readonly [Value, string]>;
  onSelect: (value: Value) => void;
}) {
  return (
    <fieldset className="reader-setting">
      <legend>{label}</legend>
      <div className="reader-options">
        {options.map(([option, text]) => (
          <button key={option} className="reader-button" type="button" aria-pressed={option === value} onClick={() => onSelect(option)}>{text}</button>
        ))}
      </div>
    </fieldset>
  );
}

export function ReaderSettings({ id, panelRef, closeRef, preferences, onChange, onClose, onReset, sourceAction }: {
  id: string;
  panelRef: Ref<HTMLElement>;
  closeRef: Ref<HTMLButtonElement>;
  preferences: ReaderPreferences;
  onChange: (preferences: ReaderPreferences) => void;
  onClose: () => void;
  onReset: () => void;
  sourceAction?: { showingSource: boolean; onToggle: () => void };
}) {
  const { t } = useTranslation();
  const titleId = useId();

  return (
    <section id={id} ref={panelRef} className="reader-settings" role="dialog" aria-labelledby={titleId}>
      <header>
        <h3 id={titleId}>{t('pushMessages.settings')}</h3>
        <button className="reader-button" type="button" ref={closeRef} aria-label={t('common.close')} onClick={onClose}><ReaderIcon name="close" /></button>
      </header>
      <ReadingOptions label={t('pushMessages.appearance')} value={preferences.appearance} options={[
        ['system', t('pushMessages.systemAppearance')], ['light', t('pushMessages.lightAppearance')],
        ['paper', t('pushMessages.paperAppearance')], ['dark', t('pushMessages.darkAppearance')],
      ]} onSelect={appearance => onChange({ ...preferences, appearance })} />
      <ReadingOptions label={t('pushMessages.font')} value={preferences.font} options={[
        ['sans', t('pushMessages.sansFont')], ['serif', t('pushMessages.serifFont')], ['mono', t('pushMessages.monoFont')],
      ]} onSelect={font => onChange({ ...preferences, font })} />
      <fieldset className="reader-setting">
        <legend>{t('pushMessages.fontSize')}</legend>
        <div className="reader-options reader-stepper">
          <button className="reader-button" type="button" aria-label={t('pushMessages.smallerText')} disabled={preferences.size <= readerMinSize} onClick={() => onChange({ ...preferences, size: preferences.size - 1 })}>−</button>
          <output>{preferences.size} px</output>
          <button className="reader-button" type="button" aria-label={t('pushMessages.largerText')} disabled={preferences.size >= readerMaxSize} onClick={() => onChange({ ...preferences, size: preferences.size + 1 })}>+</button>
        </div>
      </fieldset>
      <ReadingOptions label={t('pushMessages.lineSpacing')} value={preferences.line} options={[
        [readerLineHeights[0], t('pushMessages.compactSpacing')], [readerLineHeights[1], t('pushMessages.standard')],
        [readerLineHeights[2], t('pushMessages.roomySpacing')],
      ]} onSelect={line => onChange({ ...preferences, line })} />
      <ReadingOptions label={t('pushMessages.pageWidth')} value={preferences.width} options={[
        [readerWidths[0], t('pushMessages.narrowPage')], [readerWidths[1], t('pushMessages.standard')],
        [readerWidths[2], t('pushMessages.widePage')],
      ]} onSelect={width => onChange({ ...preferences, width })} />
      <footer>
        {sourceAction && (
          <button type="button" className="reader-button push-reader-settings-source" onClick={sourceAction.onToggle}>
            {t(sourceAction.showingSource ? 'pushMessages.returnToReading' : 'pushMessages.viewSource')}
          </button>
        )}
        <button className="reader-button" type="button" onClick={onReset}>{t('pushMessages.resetSettings')}</button>
      </footer>
    </section>
  );
}
