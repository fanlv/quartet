import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAvailableAIProviderList } from '../../api/aiProviders';
import { useAuthPrincipal } from '../../auth';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import type { AIProviderInfo } from '../../types';
import {
  dispatchMessagePresetsChanged,
  findMessagePresetAIProvider,
  responseError,
  type MessagePreset,
  type MessagePresetLoadError,
  type MessagePresetScopeResponse,
  type OrphanMessagePreset,
} from '../../utils/messagePresets';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from '../AIProviderModelPicker';
import '../FormControls.css';
import './MessagePresetSettings.css';

interface AgentOption { id: string; title: string; workdir: string; }
type Scope = { type: 'global' } | { type: 'agent'; id: string } | { type: 'orphan'; id: string };
interface Props { onDirtyChange?: (dirty: boolean) => void; }

function newPreset(): MessagePreset {
  const suffix = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return { id: `preset-${suffix}`, name: '', content: '' };
}
function cloneMessages(items: MessagePreset[]) { return items.map((item) => ({ ...item })); }

function ProjectOption({ value, name, workdir }: { value: string; name: string; workdir?: string }) {
  return <option value={value} data-workdir={workdir || undefined} aria-label={workdir ? `${name}, ${workdir}` : undefined}>{name}</option>;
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
  const canReadGlobal = principal?.permissions.includes('config.read') ?? false;
  const canWriteGlobal = principal?.permissions.includes('config.write') ?? false;
  const canReadAgent = principal?.permissions.includes('message-presets.read') ?? false;
  const canWriteAgent = principal?.permissions.includes('message-presets.write') ?? false;
  const canReadAIProviders = principal?.permissions.includes('ai-provider.read') ?? false;
  const canPreview = principal?.permissions.includes('job.execute') ?? false;
  const [providers, setProviders] = useState<AIProviderInfo[]>([]);
  const [providerLoadError, setProviderLoadError] = useState('');
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [orphans, setOrphans] = useState<OrphanMessagePreset[]>([]);
  const orphansRef = useRef<OrphanMessagePreset[]>([]);
  const scopeLoadSequence = useRef(0);
  const newPresetToFocus = useRef<string | null>(null);
  const scopeSelectId = useId();
  const scopeWorkdirId = useId();
  const [orphanErrors, setOrphanErrors] = useState<MessagePresetLoadError[]>([]);
  const [scope, setScope] = useState<Scope>(() => canReadGlobal ? { type: 'global' } : { type: 'agent', id: '' });
  const [revision, setRevision] = useState('missing');
  const [messages, setMessages] = useState<MessagePreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingAgents, setLoadingAgents] = useState(canReadAgent);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const canWriteScope = scope.type === 'global' ? canWriteGlobal : scope.type === 'agent' ? canWriteAgent : false;
  const selectedOrphan = scope.type === 'orphan' ? orphans.find((item) => item.config.agentId === scope.id) : undefined;
  const selectedAgent = scope.type === 'agent' ? agents.find((agent) => agent.id === scope.id) : undefined;
  const workdir = selectedAgent?.workdir || selectedOrphan?.config.agentWorkdir;
  const firstAgentId = agents[0]?.id || '';
  const scopeValue = scope.type === 'global' ? 'global' : scope.id ? `${scope.type}:${scope.id}` : '';
  const canEdit = Boolean(scopeValue) && canWriteScope && !loading && !saving && !loadError;

  const loadScope = useCallback(async (nextScope: Scope) => {
    const request = ++scopeLoadSequence.current;
    setLoading(true);
    setLoadError(null);
    try {
      if (nextScope.type === 'orphan') {
        const item = orphansRef.current.find((candidate) => candidate.config.agentId === nextScope.id);
        if (!item) throw new Error(t('settings.messagePresets.orphanMissing'));
        setRevision(item.revision);
        setMessages(cloneMessages(item.config.messages || []));
      } else {
        const url = nextScope.type === 'global' ? '/api/v1/config/message-presets/global' : `/api/v1/config/message-presets/agents/${encodeURIComponent(nextScope.id)}`;
        const response = await fetch(url, { cache: 'no-store' });
        if (!response.ok) throw new Error(await responseError(response));
        const body = await response.json() as MessagePresetScopeResponse;
        if (request !== scopeLoadSequence.current) return;
        setRevision(body.revision);
        setMessages(cloneMessages(body.config.messages || []));
      }
      if (request !== scopeLoadSequence.current) return;
      setDirty(false);
    } catch (error) {
      if (request !== scopeLoadSequence.current) return;
      setMessages([]);
      setLoadError(error instanceof Error ? error.message : String(error));
      setDirty(false);
    } finally {
      if (request === scopeLoadSequence.current) setLoading(false);
    }
  }, [t]);

  const loadMetadata = useCallback(async () => {
    const requests: Promise<void>[] = [];
    if (canReadAgent) requests.push(fetch('/api/v1/agent/list', { cache: 'no-store' }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json();
      setAgents(body.agents || []);
    }).finally(() => setLoadingAgents(false)));
    if (canReadGlobal) requests.push(fetch('/api/v1/config/message-presets/orphans', { cache: 'no-store' }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json() as { configs?: OrphanMessagePreset[]; errors?: MessagePresetLoadError[] };
      orphansRef.current = body.configs || [];
      setOrphans(orphansRef.current);
      setOrphanErrors(body.errors || []);
    }));
    try { await Promise.all(requests); }
    catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
  }, [canReadGlobal, canReadAgent]);

  useEffect(() => { void loadMetadata(); }, [loadMetadata]);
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
  useEffect(() => {
    if (scope.type === 'global' && !canReadGlobal) {
      setScope({ type: 'agent', id: firstAgentId });
      return;
    }
    if (scope.type === 'agent' && !scope.id && firstAgentId) {
      setScope({ type: 'agent', id: firstAgentId });
      return;
    }
    if (scope.type === 'agent' && !scope.id) {
      setLoading(false);
      return;
    }
    void loadScope(scope);
  }, [canReadGlobal, firstAgentId, loadScope, scope]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  const chooseScope = (value: string) => {
    if (!value || value === scopeValue || saving) return;
    if (dirty && !window.confirm(t('settings.messagePresets.discardConfirm'))) return;
    setLoading(true);
    setNotice(null);
    if (value === 'global') setScope({ type: 'global' });
    else if (value.startsWith('agent:')) setScope({ type: 'agent', id: value.slice('agent:'.length) });
    else setScope({ type: 'orphan', id: value.slice('orphan:'.length) });
  };
  const changeMessages = (next: MessagePreset[]) => { setMessages(next); setDirty(true); setNotice(null); };
  const addPreset = () => {
    const preset = newPreset();
    newPresetToFocus.current = preset.id;
    changeMessages([...messages, preset]);
  };

  const save = async () => {
    if (!canEdit || !dirty || scope.type === 'orphan') return;
    setSaving(true); setNotice(null);
    try {
      const url = scope.type === 'global' ? '/api/v1/config/message-presets/global' : `/api/v1/config/message-presets/agents/${encodeURIComponent(scope.id)}`;
      const response = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, messages }) });
      if (!response.ok) throw new Error(await responseError(response));
      const body = await response.json() as MessagePresetScopeResponse;
      setRevision(body.revision); setMessages(cloneMessages(body.config.messages || [])); setDirty(false);
      setNotice({ kind: 'success', text: t('settings.messagePresets.saved') });
      await dispatchMessagePresetsChanged(principal?.user.id, scope.type === 'agent' ? scope.id : undefined, body.config.messages ?? []);
      await loadMetadata();
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setSaving(false); }
  };

  const deleteOrphan = async () => {
    if (!selectedOrphan || !canWriteGlobal || !window.confirm(t('settings.messagePresets.deleteOrphanConfirm'))) return;
    setSaving(true);
    try {
      const id = selectedOrphan.config.agentId || '';
      const response = await fetch(`/api/v1/config/message-presets/orphans/${encodeURIComponent(id)}?revision=${encodeURIComponent(selectedOrphan.revision)}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(await responseError(response));
      await loadMetadata();
      setLoading(true);
      setScope(canReadGlobal ? { type: 'global' } : { type: 'agent', id: firstAgentId });
      setNotice({ kind: 'success', text: t('settings.messagePresets.deleted') });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setSaving(false); }
  };

  const rebindOrphan = async (targetAgentId: string) => {
    if (!selectedOrphan || !targetAgentId || !canWriteGlobal || !canWriteAgent) return;
    setSaving(true);
    try {
      const sourceID = selectedOrphan.config.agentId || '';
      const targetResponse = await fetch(`/api/v1/config/message-presets/agents/${encodeURIComponent(targetAgentId)}`, { cache: 'no-store' });
      if (!targetResponse.ok) throw new Error(await responseError(targetResponse));
      const targetConfig = await targetResponse.json() as MessagePresetScopeResponse;
      if (targetConfig.revision !== 'missing') throw new Error(t('settings.messagePresets.targetHasPresets'));
      const response = await fetch(`/api/v1/config/message-presets/orphans/${encodeURIComponent(sourceID)}/rebind`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision: selectedOrphan.revision, targetAgentId }) });
      if (!response.ok) throw new Error(await responseError(response));
      await dispatchMessagePresetsChanged(principal?.user.id, targetAgentId);
      await loadMetadata();
      setLoading(true);
      setScope({ type: 'agent', id: targetAgentId });
      setNotice({ kind: 'success', text: t('settings.messagePresets.rebound') });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setSaving(false); }
  };

  const availableRebindTargets = useMemo(() => agents.filter((agent) => !orphans.some((item) => item.config.agentId === agent.id)), [orphans, agents]);

  const movePreset = (index: number, offset: number) => {
    const target = index + offset;
    const next = [...messages];
    [next[index], next[target]] = [next[target], next[index]];
    changeMessages(next);
  };
  const updatePreset = (index: number, fields: Partial<Omit<MessagePreset, 'id'>>) => {
    changeMessages(messages.map((item, i) => i === index ? { ...item, ...fields } : item));
  };

  const busy = loading || (!scopeValue && canReadAgent && loadingAgents);
  const empty = messages.length === 0;
  const showFooter = canWriteScope && Boolean(scopeValue) && !busy && !loadError && (!empty || dirty);
  const feedback = notice && (
    <div className={`settings-message ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>
  );

  return (
    <div className="preset-settings" data-testid="message-preset-settings">
      <header className="preset-settings-header">
        <div className="preset-settings-intro">
          <h3>{t('settings.messagePresets.title')}</h3>
          <p>{t('settings.messagePresets.description')}</p>
        </div>
        <div className="preset-scope">
          <label className="settings-label" htmlFor={scopeSelectId}>{t('settings.messagePresets.scope')}</label>
          <select
            id={scopeSelectId}
            className="settings-input preset-select"
            value={scopeValue}
            disabled={saving || !scopeValue}
            onChange={(event) => chooseScope(event.target.value)}
            aria-describedby={workdir ? scopeWorkdirId : undefined}
          >
            {!scopeValue && <option value="">{busy ? t('common.loading') : t('settings.messagePresets.noProjects')}</option>}
            {canReadGlobal && <option value="global">{t('settings.messagePresets.global')}</option>}
            {canReadAgent && agents.length > 0 && (
              <optgroup label={t('settings.messagePresets.projects')}>
                {agents.map((agent) => <ProjectOption key={agent.id} value={`agent:${agent.id}`} name={agent.title || agent.id} workdir={agent.workdir} />)}
              </optgroup>
            )}
            {canReadGlobal && orphans.length > 0 && (
              <optgroup label={t('settings.messagePresets.unbound')}>
                {orphans.map(({ config }) => (
                  <ProjectOption
                    key={config.agentId}
                    value={`orphan:${config.agentId}`}
                    name={t('settings.messagePresets.orphanLabel', { name: config.agentTitle || config.agentId })}
                    workdir={config.agentWorkdir}
                  />
                ))}
              </optgroup>
            )}
          </select>
          {workdir && <div id={scopeWorkdirId} className="preset-scope-workdir">{workdir}</div>}
        </div>
      </header>

      {orphanErrors.map((error) => <div key={`${error.file}:${error.error}`} className="settings-message error" role="alert">{error.file}: {error.error}</div>)}
      {providerLoadError && <div className="settings-message error" role="alert">{providerLoadError}</div>}
      {!showFooter && feedback}
      {selectedOrphan && (
        <div className="preset-orphan-actions">
          <strong>{t('settings.messagePresets.unbound')}</strong>
          {canWriteGlobal && (
            <div className="preset-orphan-controls">
              {canWriteAgent && (
                <select
                  className="settings-input preset-select"
                  aria-label={t('settings.messagePresets.rebind')}
                  value=""
                  onChange={(event) => void rebindOrphan(event.target.value)}
                  disabled={saving || availableRebindTargets.length === 0}
                >
                  <option value="" disabled>
                    {availableRebindTargets.length > 0 ? t('settings.messagePresets.rebind') : t('settings.messagePresets.noRebindTargets')}
                  </option>
                  {availableRebindTargets.map((agent) => <ProjectOption key={agent.id} value={agent.id} name={agent.title || agent.id} workdir={agent.workdir} />)}
                </select>
              )}
              <button type="button" className="settings-btn settings-btn-danger" onClick={() => void deleteOrphan()} disabled={saving}>
                {t('common.delete')}
              </button>
            </div>
          )}
        </div>
      )}

      {busy && <div className="preset-empty" role="status">{t('common.loading')}</div>}
      {!busy && loadError && <div className="settings-message error" role="alert">{loadError}</div>}
      {!busy && !loadError && scopeValue && empty && (
        <div className="preset-empty">
          <strong>{t('settings.messagePresets.empty')}</strong>
          {canWriteScope && (
            <button type="button" className="settings-btn settings-btn-primary" onClick={addPreset} disabled={!canEdit}>
              <span aria-hidden="true">+</span>{t('settings.messagePresets.add')}
            </button>
          )}
        </div>
      )}
      {!busy && !loadError && !empty && (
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
                readOnly={!canWriteScope}
                disabled={saving}
                placeholder={t('settings.messagePresets.namePlaceholder')}
                onChange={(event) => updatePreset(index, { name: event.target.value })}
              />
              <textarea
                className="settings-input"
                aria-label={t('settings.messagePresets.contentPlaceholder')}
                value={item.content}
                readOnly={!canWriteScope}
                disabled={saving}
                rows={4}
                placeholder={t('settings.messagePresets.contentPlaceholder')}
                onChange={(event) => updatePreset(index, { content: event.target.value })}
              />
              <PresetConfigurationFields preset={item} providers={providers} disabled={!canEdit} canPreview={canPreview}
                onChange={(field, value) => updatePreset(index, { [field]: value || undefined })} />
              {canWriteScope && (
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
