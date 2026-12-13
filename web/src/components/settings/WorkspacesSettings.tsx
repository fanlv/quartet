import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../../auth';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import { AgentAvatar } from '../AgentAvatar';
import { DirPicker } from '../DirPicker';
import type { AIProviderInfo, WorkspaceRecord } from '../../types';
import {
  DEFAULT_WORKSPACE_ID,
  isDefaultWorkspace,
  registerWorkspacePrefs,
  registerWorkspaceColors,
  workspaceColor,
  type WorkspacePrefs,
} from '../../utils/workspace';
import './WorkspacesSettings.css';

type WorkspaceItem = WorkspaceRecord;
type AgentSettings = WorkspaceItem & { instructions: string };

async function readResponseError(res: Response) {
  const body = await res.text().catch((err) => String(err));
  return body || `HTTP ${res.status} ${res.statusText}`;
}

export function WorkspacesSettings() {
  const { t } = useTranslation();
  const canWrite = useAuthPrincipal()?.permissions.includes('config.write') === true;
  const [workspaces, setWorkspaces] = useState<WorkspaceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [formState, setFormState] = useState<{ mode: 'closed' } | { mode: 'create' } | { mode: 'edit'; ws: AgentSettings }>({ mode: 'closed' });
  const [deleteConfirm, setDeleteConfirm] = useState<WorkspaceItem | null>(null);
  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [regenerating, setRegenerating] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);

  const applyWorkspaceList = useCallback((list: WorkspaceItem[]) => {
    registerWorkspaceColors(list);
    setWorkspaces(list);
    for (const ws of list) {
      try { localStorage.setItem(`workspace_${ws.id}`, JSON.stringify(ws)); } catch { /* ignore */ }
    }
    window.dispatchEvent(new CustomEvent('quartet:workspace-list-updated', { detail: list }));
  }, []);

  const refresh = useCallback(async () => {
    setError('');
    try {
      const res = await fetch('/api/v1/agent/list');
      if (!res.ok) throw new Error(await readResponseError(res));
      const data = await res.json() as { agents: WorkspaceItem[]; warnings?: string[] };
      applyWorkspaceList(data.agents);
      setWarnings(data.warnings ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyWorkspaceList]);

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
        alert(`${t('settings.workspace.regenerateFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      const list: WorkspaceItem[] = data.agents;
      applyWorkspaceList(list);
    } catch (err) {
      alert(`${t('settings.workspace.regenerateFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRegenerating(false);
    }
  }, [applyWorkspaceList, regenerating, t]);

  const handleFavorite = useCallback(async (ws: WorkspaceItem) => {
    if (organizing) return;
    setOrganizing(true);
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(ws.id)}/favorite`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: !ws.favorite }),
      });
      if (!res.ok) {
        alert(`${t('settings.workspace.favoriteFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      applyWorkspaceList(data.agents as WorkspaceItem[]);
    } catch (err) {
      alert(`${t('settings.workspace.favoriteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOrganizing(false);
    }
  }, [applyWorkspaceList, organizing, t]);

  const handleMove = useCallback(async (index: number, direction: -1 | 1) => {
    if (organizing) return;
    const targetIndex = index + direction;
    const ws = workspaces[index];
    const target = workspaces[targetIndex];
    if (!ws || !target || ws.favorite !== target.favorite) return;

    const reordered = workspaces.slice();
    [reordered[index], reordered[targetIndex]] = [reordered[targetIndex], reordered[index]];
    setOrganizing(true);
    try {
      const res = await fetch('/api/v1/agent/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds: reordered.map((item) => item.id) }),
      });
      if (!res.ok) {
        alert(`${t('settings.workspace.orderFailed')}: ${await readResponseError(res)}`);
        return;
      }
      const data = await res.json();
      applyWorkspaceList(data.agents as WorkspaceItem[]);
    } catch (err) {
      alert(`${t('settings.workspace.orderFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOrganizing(false);
    }
  }, [applyWorkspaceList, organizing, t, workspaces]);

  const handleDelete = useCallback(async () => {
    if (!deleteConfirm) return;
    const id = deleteConfirm.id;
    setDeleteConfirm(null);
    try {
      const res = await fetch(`/api/v1/agent/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        alert(`${t('settings.workspace.deleteFailed')}: ${await readResponseError(res)}`);
        return;
      }
      try { localStorage.removeItem(`workspace_${id}`); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('quartet:workspace-deleted', { detail: { id } }));
      void refresh();
    } catch (err) {
      alert(`${t('settings.workspace.deleteFailed')}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [deleteConfirm, refresh, t]);

  return (
    <div className="ws-settings">
      <div className="ws-settings-header">
        <h3>{t('settings.workspace.title')}</h3>
        {canWrite && <div className="ws-settings-header-actions">
          <button
            className="ws-settings-regen"
            onClick={handleRegenerateColors}
            disabled={regenerating || loading || workspaces.length === 0}
            title={t('settings.workspace.regenerateColors')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 2v6h-6" />
              <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
              <path d="M3 22v-6h6" />
              <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            </svg>
            {regenerating ? t('settings.workspace.regenerating') : t('settings.workspace.regenerateColors')}
          </button>
          <button className="ws-settings-create" disabled={opening} onClick={() => setFormState({ mode: 'create' })}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            {t('settings.workspace.createWorkspace')}
          </button>
        </div>}
      </div>
      {error && <p role="alert" className="ws-form-error">{error}</p>}
      {warnings.map((warning) => <p key={warning} className="ws-form-error">{warning}</p>)}

      {loading ? (
        <div className="ws-settings-empty">{t('common.loading')}</div>
      ) : workspaces.length === 0 ? (
        <div className="ws-settings-empty">{t('settings.workspace.noWorkspaces')}</div>
      ) : (
        <div className="ws-settings-list">
          {workspaces.map((ws, index) => {
            const isDefault = isDefaultWorkspace(ws.id);
            const canMoveUp = !isDefault && index > 0 && !isDefaultWorkspace(workspaces[index - 1].id) && workspaces[index - 1].favorite === ws.favorite;
            const canMoveDown = !isDefault && index < workspaces.length - 1 && workspaces[index + 1].favorite === ws.favorite;
            return (
              <div key={ws.id} className="ws-settings-row">
                <AgentAvatar name={ws.title || ws.id} avatarUrl={ws.avatarUrl} color={workspaceColor(ws)} size={36} />
                <div className="ws-settings-row-main">
                  <div className="ws-settings-row-title">
                    {ws.title || ws.id}
                    {isDefault && <span className="ws-settings-row-badge">{t('settings.workspace.defaultBadge')}</span>}
                  </div>
                  <div className="ws-settings-row-path">{ws.workdir || t('settings.workspace.noWorkdir')}</div>
                  {(ws.defaultAIProvider || ws.defaultModel) && (
                    <div className="ws-settings-row-prefs">
                      {t('settings.workspace.defaultPrefs', { aiProvider: ws.defaultAIProvider || '—', model: ws.defaultModel || '—' })}
                    </div>
                  )}
                </div>
                {canWrite && <div className="ws-settings-row-order">
                  <button
                    className={`ws-settings-favorite${ws.favorite ? ' active' : ''}`}
                    onClick={() => void handleFavorite(ws)}
                    disabled={organizing}
                    aria-label={ws.favorite ? t('settings.workspace.unfavorite') : t('settings.workspace.favorite')}
                    title={ws.favorite ? t('settings.workspace.unfavorite') : t('settings.workspace.favorite')}
                  >{ws.favorite ? '★' : '☆'}</button>
                  <button
                    onClick={() => void handleMove(index, -1)}
                    disabled={organizing || !canMoveUp}
                    aria-label={t('settings.workspace.moveUp')}
                    title={t('settings.workspace.moveUp')}
                  >↑</button>
                  <button
                    onClick={() => void handleMove(index, 1)}
                    disabled={organizing || !canMoveDown}
                    aria-label={t('settings.workspace.moveDown')}
                    title={t('settings.workspace.moveDown')}
                  >↓</button>
                </div>}
                <div className="ws-settings-row-actions">
                  <button disabled={opening} onClick={() => void openAgent(ws.id)}>{canWrite ? t('common.edit') : t('settings.workspace.view')}</button>
                  {canWrite && !isDefault && <button
                    className="danger"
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
        <WorkspaceFormModal
          mode={formState.mode}
          initial={formState.mode === 'edit' ? formState.ws : undefined}
          aiProviders={aiProviders}
          canWrite={canWrite}
          onClose={() => setFormState({ mode: 'closed' })}
          onSaved={() => { setFormState({ mode: 'closed' }); void refresh(); }}
        />
      )}

      {deleteConfirm && (
        <div className="ws-settings-modal-overlay" onClick={() => setDeleteConfirm(null)}>
          <div className="ws-settings-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('settings.workspace.deleteWorkspace')}</h3>
            <p>{t('settings.workspace.deleteConfirm', { title: deleteConfirm.title || deleteConfirm.id })}</p>
            <div className="ws-settings-modal-actions">
              <button onClick={() => setDeleteConfirm(null)}>{t('common.cancel')}</button>
              <button className="danger" onClick={handleDelete}>{t('common.delete')}</button>
            </div>
          </div>
        </div>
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

function WorkspaceFormModal({ mode, initial, aiProviders, canWrite, onClose, onSaved }: FormProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(initial?.title || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [workdir, setWorkdir] = useState(initial?.workdir || '');
  const [baselineWorkdir, setBaselineWorkdir] = useState(initial?.workdir || '');
  const [showDirPicker, setShowDirPicker] = useState(false);
  const [prefs, setPrefs] = useState<WorkspacePrefs>(() => ({
    defaultAIProvider: initial?.defaultAIProvider,
    defaultModel: initial?.defaultModel,
  }));
  const [thoughtLevel, setThoughtLevel] = useState(initial?.defaultThoughtLevel || '');
  const [instructions, setInstructions] = useState(initial?.instructions || '');
  const [avatarDataUrl, setAvatarDataUrl] = useState<string>();
  const [readingAvatar, setReadingAvatar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Prefill the workdir picker for new workspaces with the backend's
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

  const requestClose = useCallback(() => {
    if (isDirty && !window.confirm(t('settings.workspace.discardConfirm'))) return;
    onClose();
  }, [isDirty, onClose, t]);

  useEffect(() => {
    if (showDirPicker) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (e.target instanceof Element && e.target.closest('select:is(:open)')) return;
      e.preventDefault();
      requestClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [showDirPicker, requestClose]);

  const isDefault = initial ? isDefaultWorkspace(initial.id) : false;

  const selectedAIProviderInfo = prefs.defaultAIProvider
    ? aiProviders.find((a) => a.ai_provider_id === prefs.defaultAIProvider || a.type === prefs.defaultAIProvider)
    : undefined;
  const availableModels = selectedAIProviderInfo?.models?.availableModels || [];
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
      setError(reader.error?.message || t('settings.workspace.avatarReadError'));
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
      registerWorkspacePrefs(saved.id, saved);
      try {
        localStorage.removeItem(`workspacePrefs_${saved.id}`);
        localStorage.setItem(`workspace_${saved.id}`, JSON.stringify(saved));
      } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('quartet:workspace-updated', { detail: saved }));
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="ws-settings-modal-overlay">
        <div className="ws-settings-modal ws-form-modal" role="dialog" aria-modal="true" aria-labelledby="agent-settings-heading">
          <h3 id="agent-settings-heading">{canWrite ? t(mode === 'edit' ? 'settings.workspace.formEdit' : 'settings.workspace.formCreate') : t('settings.workspace.title')}</h3>
          {isDefault && <p className="ws-form-hint">{t('settings.workspace.formDefaultHint', { id: DEFAULT_WORKSPACE_ID })}</p>}
          <fieldset className="ws-form-fields" disabled={!canWrite || saving}>
            <div className="ws-form-field">
              <label htmlFor="agent-avatar-input">{t('settings.workspace.avatar')}</label>
              <div className="ws-form-avatar">
                <AgentAvatar name={title} avatarUrl={avatarUrl} color={initial?.color} size={44} />
                {canWrite && <input id="agent-avatar-input" type="file" accept="image/png,image/jpeg,image/gif,image/webp"
                  disabled={readingAvatar} onChange={(e) => { readAvatar(e.target.files?.[0]); e.target.value = ''; }} />}
                {canWrite && avatarUrl && <button type="button" disabled={readingAvatar} onClick={() => setAvatarDataUrl('')}>{t('settings.workspace.removeAvatar')}</button>}
              </div>
            </div>
            <div className="ws-form-field">
              <label htmlFor="agent-name">{t('settings.workspace.formName')}</label>
              <input id="agent-name" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('settings.workspace.formNamePlaceholder')} />
            </div>
            <div className="ws-form-field">
              <label htmlFor="agent-description">{t('settings.workspace.formDescription')}</label>
              <textarea id="agent-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('settings.workspace.formDescPlaceholder')} rows={2} />
            </div>
            <div className="ws-form-field">
              <label htmlFor="agent-workdir">{t('settings.workspace.formWorkdir')}</label>
              <div className="ws-form-workdir">
                <input id="agent-workdir" value={workdir} onChange={(e) => setWorkdir(e.target.value)} placeholder={t('settings.workspace.formWorkdirPlaceholder')} />
                <button onClick={() => setShowDirPicker(true)}>{t('common.browse')}</button>
              </div>
              <span className="ws-form-hint">{t('settings.workspace.workdirHint')}</span>
            </div>
            <div className="ws-form-field">
              <label htmlFor="agent-provider">{t('settings.workspace.formDefaultAIProvider')}</label>
              <select
                id="agent-provider"
                value={prefs.defaultAIProvider || ''}
                onChange={(e) => { setPrefs({ defaultAIProvider: e.target.value || undefined }); setThoughtLevel(''); }}
              >
                <option value="">{t('settings.workspace.formDefaultAIProviderOption')}</option>
                {prefs.defaultAIProvider && !selectedAIProviderInfo && <option value={prefs.defaultAIProvider}>{prefs.defaultAIProvider}</option>}
                {aiProviders.map((a) => {
                  const value = selectedAIProviderInfo === a ? prefs.defaultAIProvider : a.ai_provider_id || a.type;
                  return <option key={a.type} value={value}>{a.display_name || a.type}</option>;
                })}
              </select>
              <span className="ws-form-hint">{t('settings.workspace.formDefaultAIProviderHint')}</span>
            </div>
            {(availableModels.length > 0 || prefs.defaultModel) && (
              <div className="ws-form-field">
                <label htmlFor="agent-model">{t('settings.workspace.formDefaultModel')}</label>
                <select
                  id="agent-model"
                  value={prefs.defaultModel || ''}
                  onChange={(e) => { setPrefs({ ...prefs, defaultModel: e.target.value || undefined }); setThoughtLevel(''); }}
                >
                  <option value="">{t('settings.workspace.formDefaultModelOption')}</option>
                  {prefs.defaultModel && !availableModels.some((m) => m.modelId === prefs.defaultModel) && <option value={prefs.defaultModel}>{prefs.defaultModel}</option>}
                  {availableModels.map((m) => (
                    <option key={m.modelId} value={m.modelId}>{m.name}</option>
                  ))}
                </select>
              </div>
            )}
            {prefs.defaultAIProvider && (
              <div className="ws-form-field">
                <label htmlFor="agent-thought-level">{t('settings.workspace.thoughtLevel')}</label>
                <select id="agent-thought-level" value={thoughtLevel} onChange={(e) => setThoughtLevel(e.target.value)} disabled={thought.loading}>
                  <option value="">{t('settings.workspace.formDefaultModelOption')}</option>
                  {thoughtLevel && !thoughtOptions.some((level) => level.id === thoughtLevel) && <option value={thoughtLevel}>{thoughtLevel}</option>}
                  {thoughtOptions.map((level) => <option key={level.id} value={level.id}>{level.name || level.id}</option>)}
                </select>
                {thought.error && <span className="ws-form-error" role="alert">{thought.error}</span>}
              </div>
            )}
            <div className="ws-form-field">
              <label htmlFor="agent-instructions">AGENTS.md</label>
              <textarea id="agent-instructions" value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={5} spellCheck={false} />
            </div>
          </fieldset>
          {error && <div role="alert" className="ws-form-error">{error}</div>}
          <div className="ws-settings-modal-actions">
            <button type="button" onClick={requestClose}>{t('common.cancel')}</button>
            {canWrite && <button className="primary" onClick={handleSave} disabled={!canSave}>
              {saving ? t('common.saving') : (mode === 'edit' ? t('common.save') : t('common.create'))}
            </button>}
          </div>
        </div>
      </div>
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
