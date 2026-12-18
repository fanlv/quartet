import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAvailableAIProviderList } from '../../api/aiProviders';
import { useAuthPrincipal } from '../../auth';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import type { AIProviderInfo } from '../../types';
import {
  cacheSavedMessagePresets,
  canReadMessagePresets,
  canWriteMessagePresets,
  findMessagePresetAIProvider,
  MESSAGE_PRESETS_URL,
  readMessagePresetsResponse,
  type MessagePreset,
} from '../../utils/messagePresets';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from '../AIProviderModelPicker';
import '../FormControls.css';
import './MessagePresetSettings.css';

interface Props { onDirtyChange?: (dirty: boolean) => void; }

function newPreset(): MessagePreset {
  const suffix = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return { id: `preset-${suffix}`, name: '', content: '' };
}
type PresetConfigurationField = 'aiProviderId' | 'modelId' | 'thoughtLevel';

function PresetConfigurationFields({ preset, providers, disabled, canPreview, onChange }: {
  preset: MessagePreset;
  providers: AIProviderInfo[];
  disabled: boolean;
  canPreview: boolean;
  onChange: (field: PresetConfigurationField, value: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [previewThoughtLevels, setPreviewThoughtLevels] = useState(false);
  const provider = preset.aiProviderId ? findMessagePresetAIProvider(providers, preset.aiProviderId) : undefined;
  const pool = preset.aiProviderId ? (provider ? [provider] : []) : providers;
  const models = [...new Map(pool.flatMap(item => item.models?.availableModels ?? []).map(model => [model.modelId, model])).values()];
  const modelId = preset.modelId || provider?.models?.currentModelId || '';
  const canLink = Boolean(canPreview && !disabled && provider?.models && modelId);
  const linked = useACPThoughtLevels(provider?.type ?? '', modelId, canLink && previewThoughtLevels);
  const catalogLevels = pool.flatMap(item => !preset.modelId || !provider || modelId === item.models?.currentModelId
    ? item.thoughtLevels?.availableThoughtLevels ?? [] : []);
  const levels = linked.state?.availableThoughtLevels ?? [...new Map(catalogLevels.map(level => [level.id, level])).values()];
  const emptyLabel = t('settings.messagePresets.keepCurrent');
  const fields = {
    aiProviderId: t('groupChat.provider'),
    modelId: t('groupChat.model'),
    thoughtLevel: t('groupChat.thoughtLevel'),
  };
  const propsFor = (field: PresetConfigurationField) => ({
    id: id + field,
    label: fields[field],
    value: preset[field] ?? '',
    disabled,
    emptyLabel,
    onChange: (value: string) => onChange(field, value),
  });
  const idInput = (field: PresetConfigurationField) => (
    <input id={id + field} className="settings-input" value={preset[field] ?? ''} placeholder={emptyLabel}
      readOnly={disabled} spellCheck={false} onChange={event => onChange(field, event.target.value)} />
  );

  return (
    <div className="form-picker-fields preset-configuration">
      <div className="form-picker-field">
        <label htmlFor={id + 'aiProviderId'}>{fields.aiProviderId}</label>
        {providers.length ? <AIProviderPicker {...propsFor('aiProviderId')} aiProviders={providers} /> : idInput('aiProviderId')}
      </div>
      <div className="form-picker-field">
        <label htmlFor={id + 'modelId'}>{fields.modelId}</label>
        {models.length ? <ModelPicker {...propsFor('modelId')} models={models} /> : idInput('modelId')}
      </div>
      <div className="form-picker-field" onFocus={() => setPreviewThoughtLevels(true)}>
        <label htmlFor={id + 'thoughtLevel'}>{fields.thoughtLevel}</label>
        {levels.length || (canLink && !linked.state && !linked.error)
          ? <ThoughtLevelPicker {...propsFor('thoughtLevel')} levels={levels} />
          : idInput('thoughtLevel')}
      </div>
      {linked.error && <p className="settings-message error" role="alert">{linked.error}</p>}
    </div>
  );
}

export function MessagePresetSettings({ onDirtyChange }: Props) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const userId = principal?.user.id;
  const canRead = canReadMessagePresets(principal?.permissions);
  const canWrite = canWriteMessagePresets(principal?.permissions);
  const canReadAIProviders = principal?.permissions.includes('ai-provider.read') ?? false;
  const canPreview = principal?.permissions.includes('job.execute') ?? false;
  const [providers, setProviders] = useState<AIProviderInfo[]>([]);
  const [providerLoadError, setProviderLoadError] = useState('');
  const [messages, setMessages] = useState<MessagePreset[]>([]);
  const [revision, setRevision] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const newPresetToFocus = useRef<string | null>(null);
  const canEdit = canWrite && !loading && !loadError && !saving;

  useEffect(() => {
    if (!canRead || !userId) return;
    const request = new AbortController();
    const load = async () => {
      setLoading(true);
      setLoadError('');
      try {
        const response = await fetch(MESSAGE_PRESETS_URL, { cache: 'no-store', signal: request.signal });
        const body = await readMessagePresetsResponse(response, 'GET');
        if (request.signal.aborted) return;
        setRevision(body.revision);
        setMessages(body.config.messages);
        setDirty(false);
      } catch (error) {
        if (!request.signal.aborted) setLoadError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => request.abort();
  }, [canRead, userId]);

  useEffect(() => {
    if (!canReadAIProviders) return;
    let cancelled = false;
    void fetchAvailableAIProviderList().then(({ aiProviders }) => {
      if (!cancelled) {
        setProviders(aiProviders);
        setProviderLoadError('');
      }
    }).catch(error => {
      if (!cancelled) setProviderLoadError(error instanceof Error ? error.message : String(error));
    });
    return () => { cancelled = true; };
  }, [canReadAIProviders]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  const changeMessages = (next: MessagePreset[]) => {
    setMessages(next);
    setDirty(true);
    setNotice(null);
  };

  const addPreset = () => {
    const preset = newPreset();
    newPresetToFocus.current = preset.id;
    changeMessages([...messages, preset]);
  };

  const save = async () => {
    if (!canEdit || !dirty) return;
    setSaving(true);
    setNotice(null);
    try {
      const response = await fetch(MESSAGE_PRESETS_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, messages }),
      });
      const body = await readMessagePresetsResponse(response, 'PUT');
      setRevision(body.revision);
      setMessages(body.config.messages);
      setDirty(false);
      setNotice({ kind: 'success', text: t('settings.messagePresets.saved') });
      await cacheSavedMessagePresets(userId, body.config.messages);
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  };

  const movePreset = (index: number, offset: number) => {
    const target = index + offset;
    const next = [...messages];
    [next[index], next[target]] = [next[target], next[index]];
    changeMessages(next);
  };

  const updatePreset = (index: number, fields: Partial<Omit<MessagePreset, 'id'>>) => {
    changeMessages(messages.map((item, i) => i === index ? { ...item, ...fields } : item));
  };

  const empty = messages.length === 0;
  const showFooter = canWrite && !loading && !loadError && (!empty || dirty);
  const feedback = notice && (
    <div className={`settings-message ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>
  );

  if (!canRead) return null;

  return (
    <div className="preset-settings" data-testid="message-preset-settings">
      <h3 className="preset-settings-title">{t('chat.configuredMessages')}</h3>

      {providerLoadError && <div className="settings-message error" role="alert">{providerLoadError}</div>}
      {!showFooter && feedback}
      {loading && <div className="preset-empty" role="status">{t('common.loading')}</div>}
      {!loading && loadError && <div className="settings-message error" role="alert">{loadError}</div>}
      {!loading && !loadError && empty && (
        <div className="preset-empty">
          <strong>{t('settings.messagePresets.empty')}</strong>
          {canWrite && (
            <button type="button" className="settings-btn settings-btn-primary" onClick={addPreset} disabled={!canEdit}>
              <span aria-hidden="true">+</span>{t('settings.messagePresets.add')}
            </button>
          )}
        </div>
      )}
      {!loading && !loadError && !empty && (
        <div className="preset-list">
          {messages.map((item, index) => (
            <div className="preset-row" key={item.id}>
              <input
                ref={(input) => {
                  if (input && item.id === newPresetToFocus.current) {
                    newPresetToFocus.current = null;
                    input.focus();
                  }
                }}
                className="settings-input"
                aria-label={t('settings.messagePresets.namePlaceholder')}
                value={item.name || ''}
                readOnly={!canWrite}
                disabled={saving}
                placeholder={t('settings.messagePresets.namePlaceholder')}
                onChange={(event) => updatePreset(index, { name: event.target.value })}
              />
              <textarea
                className="settings-input"
                aria-label={t('settings.messagePresets.contentPlaceholder')}
                value={item.content}
                readOnly={!canWrite}
                disabled={saving}
                rows={4}
                placeholder={t('settings.messagePresets.contentPlaceholder')}
                onChange={(event) => updatePreset(index, { content: event.target.value })}
              />
              <PresetConfigurationFields preset={item} providers={providers} disabled={!canEdit} canPreview={canPreview}
                onChange={(field, value) => updatePreset(index, { [field]: value || undefined })} />
              {canWrite && (
                <div className="preset-row-actions">
                  <button type="button" className="settings-btn preset-order-button" aria-label={t('settings.agent.moveUp')} disabled={saving || index === 0} onClick={() => movePreset(index, -1)}>↑</button>
                  <button type="button" className="settings-btn preset-order-button" aria-label={t('settings.agent.moveDown')} disabled={saving || index === messages.length - 1} onClick={() => movePreset(index, 1)}>↓</button>
                  <button type="button" className="settings-btn settings-btn-danger" onClick={() => changeMessages(messages.filter((_, i) => i !== index))} disabled={saving}>{t('common.delete')}</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {showFooter && (
        <footer className="preset-footer">
          {feedback}
          <div className="preset-footer-buttons">
            {!empty && (
              <button type="button" className="settings-btn" onClick={addPreset} disabled={!canEdit}>
                <span aria-hidden="true">+</span>{t('settings.messagePresets.add')}
              </button>
            )}
            <button type="button" className="settings-btn settings-btn-primary" onClick={() => void save()} disabled={!canEdit || !dirty}>
              {saving ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}
