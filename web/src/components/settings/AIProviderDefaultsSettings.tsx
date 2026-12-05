import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { AIProviderInfo } from '../../types';
import type { AIProviderPrefs, AIProviderPrefsMap } from '../../utils/aiProviderPrefs';
import { invalidateAIProviderPrefs } from '../../utils/aiProviderPrefs';
import { readAPIResponse } from '../../api/response';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import './ACPSettings.css';
import './AIProviderDefaultsSettings.css';

const emptyPref: AIProviderPrefs = {};

export function AIProviderDefaultsSettings() {
  const { t } = useTranslation();
  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [activeAIProvider, setActiveAIProvider] = useState('');
  const [prefMap, setPrefMap] = useState<AIProviderPrefsMap>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [dirtyAIProviderIDs, setDirtyAIProviderIDs] = useState<Set<string>>(new Set());
  const dirtyVersionsRef = useRef<Record<string, number>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    setLoading(true);
    setLoadError('');
    setMessage(null);
    try {
      const [aiProviderRes, settingsRes] = await Promise.all([
        fetch('/api/v1/ai-provider/list'),
        fetch('/api/v1/config/settings/get'),
      ]);
      const [aiProviderData, settingsData] = await Promise.all([
        readAPIResponse(aiProviderRes),
        readAPIResponse(settingsRes),
      ]);

      // Only ACP AI Providers carry availableModels/modes/thoughtLevels.
      if (!Array.isArray(aiProviderData.ai_provider_list)) {
        throw new Error('AI Provider list response is missing ai_provider_list');
      }
      if (!settingsData.settings || typeof settingsData.settings !== 'object') {
        throw new Error('settings response is missing settings');
      }
      const aiProviderList = aiProviderData.ai_provider_list as AIProviderInfo[];
      const acpAIProviders = aiProviderList.filter((aiProvider) => aiProvider.available !== false);
      setAIProviders(acpAIProviders);

      const settings = settingsData.settings as { ai_provider_prefs?: AIProviderPrefsMap };
      const saved: AIProviderPrefsMap =
        settings.ai_provider_prefs && typeof settings.ai_provider_prefs === 'object'
          ? settings.ai_provider_prefs
          : {};
      const byAIProviderID: AIProviderPrefsMap = {};
      for (const aiProvider of acpAIProviders) {
        const pref = saved[aiProvider.ai_provider_id] || saved[aiProvider.type];
        if (pref) byAIProviderID[aiProvider.ai_provider_id] = pref;
      }
      setPrefMap(byAIProviderID);
      setDirtyAIProviderIDs(new Set());
      dirtyVersionsRef.current = {};

      if (acpAIProviders.length > 0) {
        setActiveAIProvider(acpAIProviders[0].ai_provider_id);
      }
    } catch (err) {
      setAIProviders([]);
      setActiveAIProvider('');
      setPrefMap({});
      setDirtyAIProviderIDs(new Set());
      dirtyVersionsRef.current = {};
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const currentAIProvider = aiProviders.find((a) => a.ai_provider_id === activeAIProvider);
  const currentPref = prefMap[activeAIProvider] || emptyPref;
  const availableModels = currentAIProvider?.models?.availableModels || [];
  const availableModes = currentAIProvider?.modes?.availableModes || [];
  const aiProviderModelId = currentAIProvider?.models?.currentModelId || '';
  const hasModel = (modelId?: string) => !!modelId && availableModels.some((m) => m.modelId === modelId);
  const defaultModelId = hasModel(currentPref.default_model_id)
    ? currentPref.default_model_id!
    : hasModel(aiProviderModelId)
      ? aiProviderModelId
      : availableModels[0]?.modelId || '';
  const {
    state: thoughtLevelState,
    loading: thoughtLevelLinking,
    error: currentThoughtLevelLinkError,
  } = useACPThoughtLevels(
    currentAIProvider?.type || '',
    defaultModelId,
    Boolean(currentAIProvider?.models),
    defaultModelId === aiProviderModelId ? currentAIProvider?.thoughtLevels || null : null,
  );
  const availableThoughtLevels = thoughtLevelState?.availableThoughtLevels || [];

  useEffect(() => {
    if (!currentAIProvider || !thoughtLevelState) return;
    const aiProviderType = currentAIProvider.ai_provider_id;
    const pref = prefMap[aiProviderType];
    if (!pref?.default_thought_level) return;

    const selectedModelId = pref.default_model_id || aiProviderModelId;
    const stillAvailable = thoughtLevelState.availableThoughtLevels.some(
      (level) => level.id === pref.default_thought_level,
    );
    if (selectedModelId !== defaultModelId || stillAvailable) return;

    setPrefMap((prev) => ({
      ...prev,
      [aiProviderType]: { ...prev[aiProviderType], default_thought_level: undefined },
    }));
    markAIProviderDirty(aiProviderType);
  }, [aiProviderModelId, currentAIProvider, defaultModelId, prefMap, thoughtLevelState]);

  const markAIProviderDirty = (aiProviderID: string) => {
    dirtyVersionsRef.current[aiProviderID] = (dirtyVersionsRef.current[aiProviderID] || 0) + 1;
    setDirtyAIProviderIDs((prev) => new Set(prev).add(aiProviderID));
  };

  const updatePref = (patch: Partial<AIProviderPrefs>) => {
    setPrefMap((prev) => ({ ...prev, [activeAIProvider]: { ...(prev[activeAIProvider] || {}), ...patch } }));
    markAIProviderDirty(activeAIProvider);
  };

  const toggleFavorite = (modelId: string) => {
    const cur = currentPref.favorite_model_ids || [];
    const next = cur.includes(modelId) ? cur.filter((id) => id !== modelId) : [...cur, modelId];
    updatePref({ favorite_model_ids: next });
  };

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);

    try {
      const failures: string[] = [];
      const savedAIProviderVersions: Array<{ aiProviderID: string; version: number }> = [];
      for (const aiProvider of aiProviders.filter((candidate) => dirtyAIProviderIDs.has(candidate.ai_provider_id))) {
        const attemptedVersion = dirtyVersionsRef.current[aiProvider.ai_provider_id] || 0;
        const pref = prefMap[aiProvider.ai_provider_id] || emptyPref;
        const res = await fetch(`/api/v1/config/settings/ai-provider/${encodeURIComponent(aiProvider.ai_provider_id)}/prefs`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prefs: pref }),
        });
        try {
          await readAPIResponse(res);
          savedAIProviderVersions.push({ aiProviderID: aiProvider.ai_provider_id, version: attemptedVersion });
        } catch (err) {
          failures.push(`${aiProvider.display_name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (savedAIProviderVersions.length > 0) {
        setDirtyAIProviderIDs((prev) => {
          const next = new Set(prev);
          savedAIProviderVersions.forEach(({ aiProviderID, version }) => {
            if (dirtyVersionsRef.current[aiProviderID] === version) next.delete(aiProviderID);
          });
          return next;
        });
        invalidateAIProviderPrefs();
      }
      if (failures.length > 0) {
        throw new Error(failures.join('\n'));
      }
      setMessage({ type: 'success', text: t('common.saveSuccess') });
    } catch (err) {
      setMessage({ type: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="account-settings"><p>{t('common.loading')}</p></div>;
  }

  if (loadError) {
    return (
      <div className="account-settings" data-testid="ai-provider-defaults-load-error">
        <section className="settings-section">
          <div className="settings-message error" role="alert">
            {t('common.loadFailed')}: {loadError}
          </div>
          <div className="settings-btn-group">
            <button className="settings-btn settings-btn-secondary" onClick={() => void loadData()}>
              {t('common.retry')}
            </button>
          </div>
        </section>
      </div>
    );
  }

  if (aiProviders.length === 0) {
    return (
      <div className="account-settings">
        <section className="settings-section">
          <h3 className="settings-section-title">{t('settings.aiProviderDefaults.sectionTitle')}</h3>
          <p className="settings-section-desc">{t('settings.aiProviderDefaults.noAIProviders')}</p>
        </section>
      </div>
    );
  }

  const favoriteIds = currentPref.favorite_model_ids || [];

  return (
    <div className="account-settings" data-testid="ai-provider-defaults-settings">
      <section className="settings-section">
        <h3 className="settings-section-title">{t('settings.aiProviderDefaults.sectionTitle')}</h3>
        <p className="settings-section-desc">{t('settings.aiProviderDefaults.sectionDesc')}</p>

        <div className="acp-ai-provider-tabs">
          {aiProviders.map((aiProvider) => (
            <div
              key={aiProvider.ai_provider_id}
              className={`acp-ai-provider-tab ${activeAIProvider === aiProvider.ai_provider_id ? 'active' : ''}`}
              onClick={() => setActiveAIProvider(aiProvider.ai_provider_id)}
            >
              {aiProvider.display_name}
            </div>
          ))}
        </div>

        {/* Favorites */}
        <div className="settings-form-group">
          <label className="settings-label">{t('settings.aiProviderDefaults.favoritesLabel')}</label>
          <span className="settings-switch-desc">{t('settings.aiProviderDefaults.favoritesDesc')}</span>
          {availableModels.length === 0 ? (
            <p className="settings-section-desc">{t('settings.aiProviderDefaults.noModels')}</p>
          ) : (
            <>
              <select
                className="settings-input ai-provider-fav-select"
                value=""
                onChange={(e) => { if (e.target.value) toggleFavorite(e.target.value); }}
              >
                <option value="">{t('settings.aiProviderDefaults.addFavoritePlaceholder')}</option>
                {availableModels
                  .filter((m) => !favoriteIds.includes(m.modelId))
                  .map((m) => (
                    <option key={m.modelId} value={m.modelId}>{m.name}</option>
                  ))}
              </select>
              {favoriteIds.length > 0 && (
                <div className="ai-provider-fav-chips">
                  {favoriteIds.map((id) => {
                    const m = availableModels.find((x) => x.modelId === id);
                    return (
                      <span key={id} className="ai-provider-fav-chip">
                        <span className="ai-provider-fav-star">★</span>
                        <span className="ai-provider-fav-chip-name">{m?.name || id}</span>
                        <button
                          type="button"
                          className="ai-provider-fav-chip-remove"
                          onClick={() => toggleFavorite(id)}
                          title={t('common.delete')}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Default model */}
        {availableModels.length > 0 && (
          <div className="settings-form-group">
            <label className="settings-label">{t('settings.aiProviderDefaults.defaultModelLabel')}</label>
            <select
              className="settings-input"
              value={currentPref.default_model_id || ''}
              onChange={(e) => updatePref({ default_model_id: e.target.value })}
            >
              <option value="">{t('common.notSet')}</option>
              {availableModels.map((m) => (
                <option key={m.modelId} value={m.modelId}>{m.name}</option>
              ))}
            </select>
          </div>
        )}

        {/* Default mode */}
        {availableModes.length > 1 && (
          <div className="settings-form-group">
            <label className="settings-label">{t('settings.aiProviderDefaults.defaultModeLabel')}</label>
            <select
              className="settings-input"
              value={currentPref.default_mode || ''}
              onChange={(e) => updatePref({ default_mode: e.target.value })}
            >
              <option value="">{t('common.notSet')}</option>
              {availableModes.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </div>
        )}

        {/* Default thought level */}
        {(availableThoughtLevels.length > 1 || thoughtLevelLinking || currentThoughtLevelLinkError) && (
          <div className="settings-form-group">
            <label className="settings-label">{t('settings.aiProviderDefaults.defaultThoughtLevelLabel')}</label>
            {availableThoughtLevels.length > 1 ? (
              <select
                className="settings-input"
                value={currentPref.default_thought_level || ''}
                onChange={(e) => updatePref({ default_thought_level: e.target.value })}
              >
                <option value="">{t('common.notSet')}</option>
                {availableThoughtLevels.map((m) => (
                  <option key={m.id} value={m.id}>{m.name}</option>
                ))}
              </select>
            ) : thoughtLevelLinking ? (
              <span className="settings-switch-desc">{t('common.loading')}</span>
            ) : null}
            {thoughtLevelLinking && availableThoughtLevels.length > 1 && (
              <span className="settings-switch-desc">{t('common.loading')}</span>
            )}
            {currentThoughtLevelLinkError && <div className="settings-message error">{currentThoughtLevelLinkError}</div>}
          </div>
        )}

        {message && (
          <div className={`settings-message ${message.type}`}>{message.text}</div>
        )}

        <div className="settings-btn-group">
          <button
            className="settings-btn settings-btn-primary"
            onClick={handleSave}
            disabled={saving || dirtyAIProviderIDs.size === 0}
            data-testid="ai-provider-defaults-save-button"
          >
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </section>
    </div>
  );
}
