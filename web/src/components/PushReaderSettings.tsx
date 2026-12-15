import { useId, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { defaultReaderPreferences, readerLineHeights, readerMaxSize, readerMinSize, readerWidths, type PushReaderPreferences } from '../utils/pushReader';

function ReadingOptions<Value extends string | number>({ label, value, options, onSelect }: {
  label: string;
  value: Value;
  options: ReadonlyArray<readonly [Value, string]>;
  onSelect: (value: Value) => void;
}) {
  return (
    <fieldset className="push-reader-setting">
      <legend>{label}</legend>
      <div className="push-reader-options">
        {options.map(([option, text]) => (
          <button key={option} type="button" aria-pressed={option === value} onClick={() => onSelect(option)}>{text}</button>
        ))}
      </div>
    </fieldset>
  );
}

export function PushReaderSettings({ id, panelRef, closeRef, preferences, source, onChange, onClose, onToggleSource }: {
  id: string;
  panelRef: Ref<HTMLElement>;
  closeRef: Ref<HTMLButtonElement>;
  preferences: PushReaderPreferences;
  source: boolean;
  onChange: (preferences: PushReaderPreferences) => void;
  onClose: () => void;
  onToggleSource: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();

  return (
    <section id={id} ref={panelRef} className="push-reader-settings" role="dialog" aria-labelledby={titleId}>
      <header>
        <h3 id={titleId}>{t('pushMessages.settings')}</h3>
        <button type="button" ref={closeRef} aria-label={t('common.close')} onClick={onClose}>×</button>
      </header>
      <ReadingOptions label={t('pushMessages.appearance')} value={preferences.appearance} options={[
        ['system', t('pushMessages.systemAppearance')], ['light', t('pushMessages.lightAppearance')],
        ['paper', t('pushMessages.paperAppearance')], ['dark', t('pushMessages.darkAppearance')],
      ]} onSelect={appearance => onChange({ ...preferences, appearance })} />
      <ReadingOptions label={t('pushMessages.font')} value={preferences.font} options={[
        ['sans', t('pushMessages.sansFont')], ['serif', t('pushMessages.serifFont')], ['mono', t('pushMessages.monoFont')],
      ]} onSelect={font => onChange({ ...preferences, font })} />
      <fieldset className="push-reader-setting">
        <legend>{t('pushMessages.fontSize')}</legend>
        <div className="push-reader-options push-reader-stepper">
          <button type="button" aria-label={t('pushMessages.smallerText')} disabled={preferences.size <= readerMinSize} onClick={() => onChange({ ...preferences, size: preferences.size - 1 })}>−</button>
          <output>{preferences.size} px</output>
          <button type="button" aria-label={t('pushMessages.largerText')} disabled={preferences.size >= readerMaxSize} onClick={() => onChange({ ...preferences, size: preferences.size + 1 })}>+</button>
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
        <button type="button" className="push-reader-settings-source" onClick={onToggleSource}>{t(source ? 'pushMessages.returnToReading' : 'pushMessages.viewSource')}</button>
        <button type="button" onClick={() => onChange(defaultReaderPreferences)}>{t('pushMessages.resetSettings')}</button>
      </footer>
    </section>
  );
}
