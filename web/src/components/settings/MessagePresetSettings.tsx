import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../../auth';
import {
  dispatchMessagePresetsChanged,
  responseError,
  type MessagePreset,
  type MessagePresetLoadError,
  type MessagePresetScopeResponse,
  type OrphanMessagePreset,
} from '../../utils/messagePresets';
import './MessagePresetSettings.css';

interface AgentOption { id: string; title: string; workdir: string; }
type Scope = { type: 'global' } | { type: 'agent'; id: string } | { type: 'orphan'; id: string };
interface Props { onDirtyChange?: (dirty: boolean) => void; }

function newPreset(): MessagePreset {
  const suffix = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return { id: `preset-${suffix}`, name: '', content: '' };
}
function cloneMessages(items: MessagePreset[]) { return items.map((item) => ({ ...item })); }

export function MessagePresetSettings({ onDirtyChange }: Props) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const canReadGlobal = principal?.permissions.includes('config.read') ?? false;
  const canWriteGlobal = principal?.permissions.includes('config.write') ?? false;
  const canReadAgent = principal?.permissions.includes('message-presets.read') ?? false;
  const canWriteAgent = principal?.permissions.includes('message-presets.write') ?? false;
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [orphans, setOrphans] = useState<OrphanMessagePreset[]>([]);
  const orphansRef = useRef<OrphanMessagePreset[]>([]);
  const scopeLoadSequence = useRef(0);
  const [orphanErrors, setOrphanErrors] = useState<MessagePresetLoadError[]>([]);
  const [scope, setScope] = useState<Scope>(() => canReadGlobal ? { type: 'global' } : { type: 'agent', id: '' });
  const [revision, setRevision] = useState('missing');
  const [messages, setMessages] = useState<MessagePreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const canWriteScope = scope.type === 'global' ? canWriteGlobal : scope.type === 'agent' ? canWriteAgent : false;
  const selectedOrphan = scope.type === 'orphan' ? orphans.find((item) => item.config.agentId === scope.id) : undefined;

  const loadScope = useCallback(async (nextScope: Scope) => {
    const request = ++scopeLoadSequence.current;
    setLoading(true);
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
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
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
    }));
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
    if (scope.type === 'global' && !canReadGlobal) {
      setScope({ type: 'agent', id: agents[0]?.id || '' });
      return;
    }
    if (scope.type === 'agent' && !scope.id && agents.length > 0) {
      setScope({ type: 'agent', id: agents[0].id });
      return;
    }
    if (scope.type === 'agent' && !scope.id) {
      setLoading(false);
      return;
    }
    void loadScope(scope);
  }, [canReadGlobal, loadScope, scope, agents]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  const scopeValue = scope.type === 'global' ? 'global' : `${scope.type}:${scope.id}`;
  const chooseScope = (value: string) => {
    if (dirty && !window.confirm(t('settings.messagePresets.discardConfirm'))) return;
    setNotice(null);
    if (value === 'global') setScope({ type: 'global' });
    else if (value.startsWith('agent:')) setScope({ type: 'agent', id: value.slice('agent:'.length) });
    else setScope({ type: 'orphan', id: value.slice('orphan:'.length) });
  };
  const changeMessages = (next: MessagePreset[]) => { setMessages(next); setDirty(true); setNotice(null); };

  const save = async () => {
    if (!canWriteScope || scope.type === 'orphan') return;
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
      await loadMetadata(); setScope(canReadGlobal ? { type: 'global' } : { type: 'agent', id: agents[0]?.id || '' });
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
      await loadMetadata(); setScope({ type: 'agent', id: targetAgentId });
      setNotice({ kind: 'success', text: t('settings.messagePresets.rebound') });
    } catch (error) { setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) }); }
    finally { setSaving(false); }
  };

  const availableRebindTargets = useMemo(() => agents.filter((agent) => !orphans.some((item) => item.config.agentId === agent.id)), [orphans, agents]);

  return <div className="preset-settings" data-testid="message-preset-settings">
    <div className="preset-settings-header"><div><h3>{t('settings.messagePresets.title')}</h3><p>{t('settings.messagePresets.description')}</p></div>
      <select className="settings-input" value={scopeValue} disabled={saving} onChange={(event) => chooseScope(event.target.value)} aria-label={t('settings.messagePresets.scope')}>
        {canReadGlobal && <option value="global">{t('settings.messagePresets.global')}</option>}
        {canReadAgent && agents.map((agent) => <option key={agent.id} value={`agent:${agent.id}`}>{agent.title || agent.id} — {agent.workdir}</option>)}
        {canReadGlobal && orphans.map((item) => <option key={item.config.agentId} value={`orphan:${item.config.agentId}`}>{t('settings.messagePresets.orphanLabel', { name: item.config.agentTitle || item.config.agentId })}</option>)}
      </select>
    </div>
    {orphanErrors.map((error) => <div key={`${error.file}:${error.error}`} className="settings-message error" role="alert">{error.file}: {error.error}</div>)}
    {notice && <div className={`settings-message ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
    {scope.type === 'orphan' && selectedOrphan && <div className="preset-orphan-actions"><div><strong>{selectedOrphan.config.agentTitle || selectedOrphan.config.agentId}</strong><span>{selectedOrphan.config.agentWorkdir}</span></div>
      {canWriteGlobal && canWriteAgent && <select className="settings-input" aria-label={t('settings.messagePresets.rebind')} defaultValue="" onChange={(event) => { if (event.target.value) void rebindOrphan(event.target.value); }} disabled={saving}><option value="">{t('settings.messagePresets.rebind')}</option>{availableRebindTargets.map((agent) => <option key={agent.id} value={agent.id}>{agent.title} — {agent.workdir}</option>)}</select>}
      {canWriteGlobal && <button type="button" className="settings-btn settings-btn-danger" onClick={() => void deleteOrphan()} disabled={saving}>{t('common.delete')}</button>}
    </div>}
    {loading ? <div className="preset-empty">{t('common.loading')}</div> : <div className="preset-list">
      {messages.length === 0 && <div className="preset-empty">{t('settings.messagePresets.empty')}</div>}
      {messages.map((item, index) => <div className="preset-row" key={item.id}><div className="preset-order">
        <button type="button" className="settings-btn" aria-label={t('settings.agent.moveUp')} disabled={!canWriteScope || index === 0} onClick={() => { const next = [...messages]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; changeMessages(next); }}>↑</button>
        <button type="button" className="settings-btn" aria-label={t('settings.agent.moveDown')} disabled={!canWriteScope || index === messages.length - 1} onClick={() => { const next = [...messages]; [next[index], next[index + 1]] = [next[index + 1], next[index]]; changeMessages(next); }}>↓</button>
      </div><div className="preset-fields"><input className="settings-input" aria-label={t('settings.messagePresets.namePlaceholder')} value={item.name || ''} disabled={!canWriteScope} placeholder={t('settings.messagePresets.namePlaceholder')} onChange={(event) => changeMessages(messages.map((candidate, i) => i === index ? { ...candidate, name: event.target.value } : candidate))}/>
        <textarea className="settings-input" aria-label={t('settings.messagePresets.contentPlaceholder')} value={item.content} disabled={!canWriteScope} rows={4} placeholder={t('settings.messagePresets.contentPlaceholder')} onChange={(event) => changeMessages(messages.map((candidate, i) => i === index ? { ...candidate, content: event.target.value } : candidate))}/></div>
        {canWriteScope && <button type="button" className="settings-btn settings-btn-danger" onClick={() => changeMessages(messages.filter((_, i) => i !== index))}>{t('common.delete')}</button>}</div>)}
    </div>}
    {scope.type !== 'orphan' && canWriteScope && <div className="preset-footer"><button type="button" className="settings-btn" onClick={() => changeMessages([...messages, newPreset()])}>{t('settings.messagePresets.add')}</button><button type="button" className="settings-btn settings-btn-primary" onClick={() => void save()} disabled={saving || !dirty}>{saving ? t('common.saving') : t('common.save')}</button></div>}
  </div>;
}
