import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../../auth';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from '../AIProviderModelPicker';
import { AgentAvatar } from '../AgentAvatar';
import { ConfirmDialog } from '../ConfirmDialog';
import { DirPicker } from '../DirPicker';
import { FormDialog } from '../FormDialog';
import type { AIProviderInfo, AgentRecord } from '../../types';
import {
  registerAgentPrefs,
  registerAgentColors,
  agentColor,
  type AgentPrefs,
} from '../../utils/agent';
import './AgentsSettings.css';

type AgentItem = AgentRecord;
type AgentSettings = AgentItem & { instructions: string };

async function readResponseError(res: Response) {
  const body = await res.text().catch((err) => String(err));
  return body || `HTTP ${res.status} ${res.statusText}`;
}

export function AgentsSettings() {
  const { t } = useTranslation();
  const canWrite = useAuthPrincipal()?.permissions.includes('config.write') === true;
  const [agents, setAgents] = useState<AgentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [formState, setFormState] = useState<{ mode: 'closed' } | { mode: 'create' } | { mode: 'edit'; ws: AgentSettings }>({ mode: 'closed' });
  const [deleteConfirm, setDeleteConfirm] = useState<AgentItem | null>(null);
  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [regenerating, setRegenerating] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);

  const applyAgentList = useCallback((list: AgentItem[]) => {
    registerAgentColors(list);
    setAgents(list);
    for (const ws of list) {
      try { localStorage.setItem(`agent_${ws.id}`, JSON.stringify(ws)); } catch { /* ignore */ }
    }
    window.dispatchEvent(new CustomEvent('quartet:agent-list-updated', { detail: list }));
  }, []);

  const refresh = useCallback(async () => {
    setError('');
    try {
      const res = await fetch('/api/v1/agent/list');
      if (!res.ok) throw new Error(await readResponseError(res));
      const data = await res.json() as { agents: AgentItem[]; warnings?: string[] };
      applyAgentList(data.agents);
      setWarnings(data.warnings ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyAgentList]);

  const openAgent = async (id: string) => {
    setOpening(true);
    setError('');
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(await readResponseError(res));
      setFormState({ mode: 'edit', ws: await res.json() as AgentSettings });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpening(false);
    }
  };

  useEffect(() => {
    void refresh();
    fetch('/api/v1/ai-provider/list')
      .then((r) => r.json())
      .then((d) => setAIProviders((d?.ai_provider_list || []).filter((aiProvider: AIProviderInfo) => aiProvider.available === true)))
      .catch(() => setAIProviders([]));
  }, [refresh]);

  const handleRegenerateColors = useCallback(async () => {
    if (regenerating) return;
    setRegenerating(true);
    try {
      const res = await fetch('/api/v1/agent/regenerate-colors', { method: 'POST' });
      if (!res.ok) {
        alert(`${t('settings.agent.regenerateFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      const list: AgentItem[] = data.agents;
      applyAgentList(list);
    } catch (err) {
      alert(`${t('settings.agent.regenerateFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRegenerating(false);
    }
  }, [applyAgentList, regenerating, t]);

  const handleFavorite = useCallback(async (ws: AgentItem) => {
    if (organizing) return;
    setOrganizing(true);
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(ws.id)}/favorite`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: !ws.favorite }),
      });
      if (!res.ok) {
        alert(`${t('settings.agent.favoriteFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      applyAgentList(data.agents as AgentItem[]);
    } catch (err) {
      alert(`${t('settings.agent.favoriteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOrganizing(false);
    }
  }, [applyAgentList, organizing, t]);

  const handleSetMain = async (agent: AgentItem) => {
    if (organizing) return;
    setOrganizing(true);
    setError('');
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(agent.id)}/main`, { method: 'PUT' });
      if (!res.ok) throw new Error(await readResponseError(res));
      const data = await res.json() as { agents: AgentItem[]; warnings?: string[] };
      applyAgentList(data.agents);
      setWarnings(data.warnings ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setOrganizing(false);
    }
  };

  const handleMove = useCallback(async (index: number, direction: -1 | 1) => {
    if (organizing) return;
    const targetIndex = index + direction;
    const ws = agents[index];
    const target = agents[targetIndex];
    if (!ws || !target || ws.favorite !== target.favorite) return;

    const reordered = agents.slice();
    [reordered[index], reordered[targetIndex]] = [reordered[targetIndex], reordered[index]];
    setOrganizing(true);
    try {
      const res = await fetch('/api/v1/agent/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds: reordered.map((item) => item.id) }),
      });
      if (!res.ok) {
        alert(`${t('settings.agent.orderFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      applyAgentList(data.agents as AgentItem[]);
    } catch (err) {
      alert(`${t('settings.agent.orderFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOrganizing(false);
    }
  }, [applyAgentList, organizing, t, agents]);

  const handleDelete = useCallback(async () => {
    if (!deleteConfirm) return;
    const id = deleteConfirm.id;
    setDeleteConfirm(null);
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        alert(`${t('settings.agent.deleteFailed')}: ${await readResponseError(res)}`);
        return;
      }
      try { localStorage.removeItem(`agent_${id}`); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('quartet:agent-deleted', { detail: { id } }));
      void refresh();
    } catch (err) {
      alert(`${t('settings.agent.deleteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [deleteConfirm, refresh, t]);

  return (
    <div className="ws-settings">
      <div className="ws-settings-header">
        <h3>{t('settings.agent.title')}</h3>
        {canWrite && <div className="ws-settings-header-actions">
          <button
            className="timer-button"
            onClick={handleRegenerateColors}
            disabled={regenerating || loading || agents.length === 0}
            title={t('settings.agent.regenerateColors')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 2v6h-6" />
              <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
              <path d="M3 22v-6h6" />
              <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            </svg>
            {regenerating ? t('settings.agent.regenerating') : t('settings.agent.regenerateColors')}
          </button>
          <button className="timer-button timer-button-primary" disabled={opening} onClick={() => setFormState({ mode: 'create' })}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            {t('settings.agent.createAgent')}
          </button>
        </div>}
      </div>
      {error && <p role="alert" className="ws-form-error">{error}</p>}
      {warnings.map((warning) => <p key={warning} className="ws-form-error">{warning}</p>)}

      {loading ? (
        <div className="ws-settings-empty">{t('common.loading')}</div>
      ) : agents.length === 0 ? (
        <div className="ws-settings-empty">{t('settings.agent.noAgents')}</div>
      ) : (
        <div className="ws-settings-list">
          {agents.map((ws, index) => {
            const isMain = ws.isMain === true;
            const canMoveUp = !isMain && index > 0 && !agents[index - 1].isMain && agents[index - 1].favorite === ws.favorite;
            const canMoveDown = !isMain && index < agents.length - 1 && agents[index + 1].favorite === ws.favorite;
            return (
              <div key={ws.id} className="ws-settings-row">
                <AgentAvatar name={ws.title || ws.id} avatarUrl={ws.avatarUrl} color={agentColor(ws)} size={36} />
                <div className="ws-settings-row-main">
                  <div className="ws-settings-row-title">
                    {ws.title || ws.id}
                    {isMain && <span className="ws-settings-row-badge">{t('settings.agent.defaultBadge')}</span>}
                  </div>
                  <div className="ws-settings-row-path">{ws.workdir || t('settings.agent.noWorkdir')}</div>
                  {(ws.defaultAIProvider || ws.defaultModel) && (
                    <div className="ws-settings-row-prefs">
                      {t('settings.agent.defaultPrefs', { aiProvider: ws.defaultAIProvider || '—', model: ws.defaultModel || '—' })}
                    </div>
                  )}
                </div>
                {canWrite && <div className="ws-settings-row-order">
                  <button
                    className={`ws-settings-favorite${ws.favorite ? ' active' : ''}`}
                    onClick={() => void handleFavorite(ws)}
                    disabled={organizing}
                    aria-label={ws.favorite ? t('settings.agent.unfavorite') : t('settings.agent.favorite')}
                    title={ws.favorite ? t('settings.agent.unfavorite') : t('settings.agent.favorite')}
                  >{ws.favorite ? '★' : '☆'}</button>
                  <button
                    onClick={() => void handleMove(index, -1)}
                    disabled={organizing || !canMoveUp}
                    aria-label={t('settings.agent.moveUp')}
                    title={t('settings.agent.moveUp')}
                  >↑</button>
                  <button
                    onClick={() => void handleMove(index, 1)}
                    disabled={organizing || !canMoveDown}
                    aria-label={t('settings.agent.moveDown')}
                    title={t('settings.agent.moveDown')}
                  >↓</button>
                </div>}
                <div className="ws-settings-row-actions">
                  <button disabled={opening} onClick={() => void openAgent(ws.id)}>{canWrite ? t('common.edit') : t('settings.agent.view')}</button>
                  {canWrite && !isMain && <button
                    disabled={organizing}
                    onClick={() => void handleSetMain(ws)}
                  >{t('settings.agent.setMain')}</button>}
                  {canWrite && !isMain && <button
                    className="danger"
                    disabled={organizing}
                    onClick={() => setDeleteConfirm(ws)}
                    title={t('common.delete')}
                  >{t('common.delete')}</button>}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {formState.mode !== 'closed' && (
        <AgentFormModal
          mode={formState.mode}
          initial={formState.mode === 'edit' ? formState.ws : undefined}
          aiProviders={aiProviders}
          canWrite={canWrite}
          onClose={() => setFormState({ mode: 'closed' })}
          onSaved={() => { setFormState({ mode: 'closed' }); void refresh(); }}
        />
      )}

      {deleteConfirm && (
        <ConfirmDialog
          title={t('settings.agent.deleteAgent')}
          message={t('settings.agent.deleteConfirm', { title: deleteConfirm.title || deleteConfirm.id })}
          confirmLabel={t('common.delete')}
          destructive
          onClose={() => setDeleteConfirm(null)}
          onConfirm={handleDelete}
        />
      )}
    </div>
  );
}

// ---- Form modal ----

interface FormProps {
  mode: 'create' | 'edit';
  initial?: AgentSettings;
  aiProviders: AIProviderInfo[];
  canWrite: boolean;
  onClose: () => void;
  onSaved: () => void;
}

function AgentFormModal({ mode, initial, aiProviders, canWrite, onClose, onSaved }: FormProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(initial?.title || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [workdir, setWorkdir] = useState(initial?.workdir || '');
  const [baselineWorkdir, setBaselineWorkdir] = useState(initial?.workdir || '');
  const [showDirPicker, setShowDirPicker] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const avatarInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [prefs, setPrefs] = useState<AgentPrefs>(() => ({
    defaultAIProvider: initial?.defaultAIProvider,
    defaultModel: initial?.defaultModel,
  }));
  const [thoughtLevel, setThoughtLevel] = useState(initial?.defaultThoughtLevel || '');
  const [instructions, setInstructions] = useState(initial?.instructions || '');
  const [avatarDataUrl, setAvatarDataUrl] = useState<string>();
  const [readingAvatar, setReadingAvatar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Prefill the workdir picker for new agents with the backend's
  // canonical default (FileManager UserHomeDir → $HOME → temp dir). Skipped in
  // edit mode and skipped if the user has already typed something before
  // the request resolves.
  useEffect(() => {
    if (mode !== 'create') return;
    let cancelled = false;
    fetch('/api/v1/agent/default-workdir')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data || typeof data.workdir !== 'string') return;
        setWorkdir((current) => (current ? current : data.workdir));
        setBaselineWorkdir((current) => (current ? current : data.workdir));
      })
      .catch(() => {
        // Non-fatal: fall back to an empty input, which the user can fill manually.
      });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const isDirty =
    title !== (initial?.title || '') ||
    description !== (initial?.description || '') ||
    workdir !== baselineWorkdir ||
    (prefs.defaultAIProvider || '') !== (initial?.defaultAIProvider || '') ||
    (prefs.defaultModel || '') !== (initial?.defaultModel || '') ||
    thoughtLevel !== (initial?.defaultThoughtLevel || '') ||
    instructions !== (initial?.instructions || '') ||
    avatarDataUrl !== undefined;

  const requestClose = () => {
    if (isDirty) setShowDiscardConfirm(true);
    else onClose();
  };

  const isMain = initial?.isMain === true;

  const selectedAIProviderInfo = prefs.defaultAIProvider
    ? aiProviders.find((a) => a.ai_provider_id === prefs.defaultAIProvider || a.type === prefs.defaultAIProvider)
    : undefined;
  const availableModels = selectedAIProviderInfo?.models?.availableModels || [];
  const providerValue = selectedAIProviderInfo?.ai_provider_id || prefs.defaultAIProvider || '';
  const modelValue = prefs.defaultModel || '';
  const canEdit = canWrite && !saving;
  const thought = useACPThoughtLevels(
    selectedAIProviderInfo?.type || '',
    prefs.defaultModel || selectedAIProviderInfo?.models?.currentModelId || selectedAIProviderInfo?.model_id || '',
    canWrite,
  );
  const thoughtOptions = thought.state?.availableThoughtLevels ?? [];

  const canSave = canWrite && title.trim() && !saving && !readingAvatar;
  const avatarUrl = avatarDataUrl ?? initial?.avatarUrl;

  const readAvatar = (file: File | undefined) => {
    if (!file) return;
    setReadingAvatar(true);
    setError('');
    const reader = new FileReader();
    reader.onload = () => {
      setAvatarDataUrl(String(reader.result));
      setReadingAvatar(false);
    };
    reader.onerror = () => {
      setError(reader.error?.message || t('settings.agent.avatarReadError'));
      setReadingAvatar(false);
    };
    reader.readAsDataURL(file);
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError('');
    try {
      const body = {
        title: title.trim(),
        description: description.trim(),
        workdir: workdir.trim(),
        defaultAIProvider: prefs.defaultAIProvider || '',
        defaultModel: prefs.defaultModel || '',
        defaultThoughtLevel: thoughtLevel,
        instructions,
        avatarBase64: avatarDataUrl?.split(',', 2).at(1) ?? avatarDataUrl,
        expectedVersion: initial?.version,
      };
      const url = initial ? `/api/v1/agent/${encodeURIComponent(initial.id)}` : '/api/v1/agent/create';
      const res = await fetch(url, {
        method: mode === 'edit' ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(await readResponseError(res));
      }
      const { instructions: _instructions, ...saved } = await res.json() as AgentSettings;
      registerAgentPrefs(saved.id, saved);
      try {
        localStorage.removeItem(`agentPrefs_${saved.id}`);
        localStorage.setItem(`agent_${saved.id}`, JSON.stringify(saved));
      } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('quartet:agent-updated', { detail: saved }));
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <FormDialog
        title={canWrite ? t(mode === 'edit' ? 'settings.agent.formEdit' : 'settings.agent.formCreate') : t('settings.agent.title')}
        busy={saving}
        onClose={requestClose}
        onSubmit={event => { event.preventDefault(); void handleSave(); }}
        initialFocus={mode === 'create' && canWrite ? nameInput : undefined}
        actions={
          <>
            <button type="button" className="timer-button" onClick={requestClose} disabled={saving}>
              {t(canWrite ? 'common.cancel' : 'common.close')}
            </button>
            {canWrite && <button type="submit" className="timer-button timer-button-primary" disabled={!canSave}>
              {saving ? t('common.saving') : t(mode === 'edit' ? 'common.save' : 'common.create')}
            </button>}
          </>
        }
      >
        <fieldset className="ws-form-fields" disabled={!canEdit}>
          <div className="ws-form-identity">
            <div className="ws-form-field">
              <div className="ws-form-label">{t('settings.agent.avatar')}</div>
              <div className="ws-form-avatar">
                <AgentAvatar name={title} avatarUrl={avatarUrl} color={initial?.color} size={36} />
                {isMain && <span className="ws-settings-row-badge">{t('settings.agent.defaultBadge')}</span>}
                {canWrite && (
                  <div className="ws-form-avatar-actions">
                    <input ref={avatarInput} id="agent-avatar-input" type="file" accept="image/png,image/jpeg,image/gif,image/webp"
                      hidden disabled={readingAvatar} onChange={(event) => {
                        readAvatar(event.currentTarget.files?.[0]);
                        event.currentTarget.value = '';
                      }} />
                    <button type="button" className="timer-button" disabled={readingAvatar} onClick={() => avatarInput.current?.click()}>
                      {t('settings.agent.chooseAvatar')}
                    </button>
                    {avatarUrl && <button type="button" className="timer-button timer-button-danger" disabled={readingAvatar}
                      onClick={() => setAvatarDataUrl('')}>{t('settings.agent.removeAvatar')}</button>}
                  </div>
                )}
              </div>
            </div>
            <div className="ws-form-field">
              <label htmlFor="agent-name">{t('settings.agent.formName')}</label>
              <input ref={nameInput} className="form-control" id="agent-name" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('settings.agent.formNamePlaceholder')} />
            </div>
          </div>
          <div className="ws-form-field">
            <label htmlFor="agent-description">{t('settings.agent.formDescription')}</label>
            <textarea className="form-control" id="agent-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('settings.agent.formDescPlaceholder')} rows={2} />
          </div>
          <div className="ws-form-field">
            <label htmlFor="agent-workdir">{t('settings.agent.formWorkdir')}</label>
            <div className="ws-form-workdir">
              <input className="form-control" id="agent-workdir" aria-describedby="agent-workdir-hint" value={workdir} onChange={(e) => setWorkdir(e.target.value)} placeholder={t('settings.agent.formWorkdirPlaceholder')} />
              <button type="button" className="timer-button" onClick={() => setShowDirPicker(true)}>{t('common.browse')}</button>
            </div>
            <span className="ws-form-hint" id="agent-workdir-hint">{t('settings.agent.workdirHint')}</span>
          </div>
          <fieldset className="form-section" aria-describedby="agent-defaults-hint">
            <legend>{t('settings.agent.formDefaults')}</legend>
            <div className="form-picker-fields">
              <div className="form-picker-field">
                <label htmlFor="agent-provider">{t('settings.agent.formDefaultAIProvider')}</label>
                <AIProviderPicker
                  id="agent-provider"
                  label={t('settings.agent.formDefaultAIProvider')}
                  value={providerValue}
                  aiProviders={aiProviders}
                  emptyLabel={t('settings.agent.formDefaultAIProviderOption')}
                  disabled={!canEdit}
                  onChange={value => {
                    if (value === providerValue) return;
                    setPrefs({ defaultAIProvider: value || undefined });
                    setThoughtLevel('');
                  }}
                />
              </div>
              {(availableModels.length > 0 || modelValue) && (
                <div className="form-picker-field">
                  <label htmlFor="agent-model">{t('settings.agent.formDefaultModel')}</label>
                  <ModelPicker
                    id="agent-model"
                    label={t('settings.agent.formDefaultModel')}
                    value={modelValue}
                    models={availableModels}
                    emptyLabel={t('settings.agent.formDefaultModelOption')}
                    disabled={!canEdit}
                    onChange={value => {
                      if (value === modelValue) return;
                      setPrefs({ ...prefs, defaultModel: value || undefined });
                      setThoughtLevel('');
                    }}
                  />
                </div>
              )}
              {prefs.defaultAIProvider && (
                <div className="form-picker-field">
                  <label htmlFor="agent-thought-level">{t('settings.agent.thoughtLevel')}</label>
                  <ThoughtLevelPicker
                    id="agent-thought-level"
                    label={t('settings.agent.thoughtLevel')}
                    value={thoughtLevel}
                    levels={thoughtOptions}
                    emptyLabel={t('settings.agent.formDefaultModelOption')}
                    disabled={!canEdit || thought.loading}
                    onChange={setThoughtLevel}
                  />
                </div>
              )}
            </div>
            <p className="ws-form-hint ws-form-defaults-hint" id="agent-defaults-hint">{t('settings.agent.formDefaultAIProviderHint')}</p>
            {thought.error && <p className="ws-form-error" role="alert">{thought.error}</p>}
          </fieldset>
          <div className="ws-form-field">
            <label htmlFor="agent-instructions">AGENTS.md</label>
            <textarea className="form-control" id="agent-instructions" value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={5} spellCheck={false} />
          </div>
        </fieldset>
        {error && <div role="alert" className="ws-form-error">{error}</div>}
      </FormDialog>
      {showDiscardConfirm && (
        <ConfirmDialog
          title={t('settings.agent.discardTitle')}
          message={t('settings.agent.discardConfirm')}
          confirmLabel={t('settings.agent.discard')}
          destructive
          onClose={() => setShowDiscardConfirm(false)}
          onConfirm={onClose}
        />
      )}
      {showDirPicker && (
        <DirPicker
          initialPath={workdir || '/'}
          onConfirm={(dir) => { setWorkdir(dir); setShowDirPicker(false); }}
          onCancel={() => setShowDirPicker(false)}
        />
      )}
    </>
  );
}
