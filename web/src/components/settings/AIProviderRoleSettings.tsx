import { useEffect, useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import type { AIProviderInfo } from '../../types';
import { useACPThoughtLevels } from '../../hooks/useACPThoughtLevels';
import { AIProviderPicker, ModelPicker, ThoughtLevelPicker } from '../AIProviderModelPicker';

// RoleConfig is the shared shape for all three AI Provider roles. Title / group-reply
// use the AI Provider's one-shot CLI, which honors model_id and acp_thought_level
// when supported.
interface RoleConfig {
  ai_provider_id: string;
  model_id: string;
  acp_mode?: string; // Existing IM session configuration is preserved on save.
  acp_thought_level: string;
}

interface AIProviderCatalogItem {
  ai_provider_id: string;
  supports_headless_print: boolean;
}

const emptyConfig: RoleConfig = {
  ai_provider_id: '',
  model_id: '',
  acp_thought_level: '',
};

async function responseData(res: Response): Promise<Record<string, unknown>> {
  const raw: unknown = await res.json().catch(() => ({}));
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  if (!res.ok || data.code !== 0) {
    const detail = [data.msg, data.message, data.error].find((value): value is string => typeof value === 'string');
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return data;
}

interface RoleAIProviderSelectorProps {
  label: string;
  aiProviderPool: AIProviderInfo[];
  config: RoleConfig;
  onChange: Dispatch<SetStateAction<RoleConfig>>;
}

// RoleAIProviderSelector renders the AI Provider picker plus the model and
// thought-level selectors for one role. It owns the model-linked thought-level
// refresh so each role can select an AI Provider+model pair independently.
function RoleAIProviderSelector({ label, aiProviderPool, config, onChange }: RoleAIProviderSelectorProps) {
  const { t } = useTranslation();
  const selectedAIProvider = aiProviderPool.find((aiProvider) => aiProvider.ai_provider_id === config.ai_provider_id);
  const modelID = config.model_id || selectedAIProvider?.models?.currentModelId || '';
  const thoughtLevelLink = useACPThoughtLevels(
    selectedAIProvider?.type || '',
    modelID,
    Boolean(selectedAIProvider?.models),
    !config.model_id || config.model_id === selectedAIProvider?.models?.currentModelId
      ? selectedAIProvider?.thoughtLevels || null
      : null,
  );

  useEffect(() => {
    const state = thoughtLevelLink.state;
    if (!state) return;
    onChange((current) => {
      if (current.ai_provider_id !== selectedAIProvider?.ai_provider_id) return current;
      const currentStillAvailable = state.availableThoughtLevels.some(
        (level) => level.id === current.acp_thought_level,
      );
      const nextThoughtLevel = currentStillAvailable
        ? current.acp_thought_level
        : state.currentThoughtLevelId;
      return nextThoughtLevel === current.acp_thought_level
        ? current
        : { ...current, acp_thought_level: nextThoughtLevel };
    });
  }, [selectedAIProvider?.ai_provider_id, thoughtLevelLink.state, onChange]);

  const selectAIProvider = (aiProviderID: string) => {
    const selected = aiProviderPool.find((aiProvider) => aiProvider.ai_provider_id === aiProviderID);
    onChange(selected ? {
      ai_provider_id: aiProviderID,
      model_id: selected.models?.currentModelId || selected.model_id || '',
      acp_thought_level: selected.thoughtLevels?.currentThoughtLevelId || '',
    } : { ...emptyConfig, ai_provider_id: aiProviderID });
  };

  const models = selectedAIProvider?.models?.availableModels || [];
  const thoughtLevels = thoughtLevelLink.state?.availableThoughtLevels || [];

  return (
    <fieldset className="form-section settings-form-group">
      <legend>{label}</legend>
      <div className="form-picker-fields">
        <div className="form-picker-field">
          <span>{t('groupChat.provider')}</span>
          <AIProviderPicker
            label={t('groupChat.provider')}
            value={config.ai_provider_id}
            aiProviders={aiProviderPool}
            emptyLabel={t('common.notSet')}
            onChange={selectAIProvider}
          />
        </div>
        {selectedAIProvider && models.length > 0 && (
          <div className="form-picker-field">
            <span>{t('groupChat.model')}</span>
            <ModelPicker
              label={t('groupChat.model')}
              value={modelID}
              models={models}
              onChange={(value) => onChange((current) => ({
                ...current,
                model_id: value,
                acp_thought_level: '',
              }))}
            />
          </div>
        )}
        {selectedAIProvider && thoughtLevels.length > 0 && (
          <div className="form-picker-field">
            <span>{t('groupChat.thoughtLevel')}</span>
            <ThoughtLevelPicker
              label={t('groupChat.thoughtLevel')}
              value={config.acp_thought_level}
              levels={thoughtLevels}
              onChange={(value) => onChange((current) => ({
                ...current,
                acp_thought_level: value,
              }))}
            />
          </div>
        )}
      </div>
      {thoughtLevelLink.loading && <span className="settings-switch-desc" role="status">{t('common.loading')}</span>}
      {thoughtLevelLink.error && (
        <div className="settings-message error" role="alert">{thoughtLevelLink.error}</div>
      )}
    </fieldset>
  );
}

function toRoleConfig(config: Partial<RoleConfig> | null | undefined): RoleConfig {
  return {
    ai_provider_id: config?.ai_provider_id || '',
    model_id: config?.model_id || '',
    acp_mode: config?.acp_mode || undefined,
    acp_thought_level: config?.acp_thought_level || '',
  };
}

// AIProviderRoleSettings renders the title / group-reply / IM-session role pickers
// and persists all three through its own save button.
export function AIProviderRoleSettings() {
  const { t } = useTranslation();
  const [aiProviders, setAIProviders] = useState<AIProviderInfo[]>([]);
  const [headlessAIProviderIDs, setHeadlessAIProviderIDs] = useState<Set<string>>(new Set());
  const [titleConfig, setTitleConfig] = useState<RoleConfig>(emptyConfig);
  const [groupConfig, setGroupConfig] = useState<RoleConfig>(emptyConfig);
  const [imConfig, setIMConfig] = useState<RoleConfig>(emptyConfig);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const oneShotAIProviders = useMemo(
    () => aiProviders.filter((aiProvider) => headlessAIProviderIDs.has(aiProvider.ai_provider_id)),
    [aiProviders, headlessAIProviderIDs],
  );

  useEffect(() => {
    const load = async () => {
      try {
        const [aiProviderRes, catalogRes, titleRes, groupRes, imRes] = await Promise.all([
          fetch('/api/v1/ai-provider/list'),
          fetch('/api/v1/ai-provider/catalog'),
          fetch('/api/v1/config/settings/title-generation-ai-provider'),
          fetch('/api/v1/config/settings/group-reply-ai-provider'),
          fetch('/api/v1/config/settings/im-session-ai-provider'),
        ]);
        const [aiProviderData, catalogData, titleData, groupData, imData] = await Promise.all([
          responseData(aiProviderRes),
          responseData(catalogRes),
          responseData(titleRes),
          responseData(groupRes),
          responseData(imRes),
        ]);
        const aiProviderList = Array.isArray(aiProviderData.ai_provider_list)
          ? (aiProviderData.ai_provider_list as AIProviderInfo[]).filter((aiProvider) => aiProvider.available !== false)
          : [];
        const catalogItems = Array.isArray(catalogData.aiProviders) ? catalogData.aiProviders as AIProviderCatalogItem[] : [];
        setAIProviders(aiProviderList);
        setHeadlessAIProviderIDs(new Set(
          catalogItems
            .filter((aiProvider) => aiProvider.supports_headless_print)
            .map((aiProvider) => aiProvider.ai_provider_id),
        ));
        setTitleConfig(toRoleConfig(titleData.config as Partial<RoleConfig> | null | undefined));
        setGroupConfig(toRoleConfig(groupData.config as Partial<RoleConfig> | null | undefined));
        setIMConfig(toRoleConfig(imData.config as Partial<RoleConfig> | null | undefined));
        setLoaded(true);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    };
    void load();
  }, []);

  const handleSave = async () => {
    if (!loaded) return;
    setSaving(true);
    setMessage(null);
    const requests: Array<[string, object]> = [
      ['/api/v1/config/settings/title-generation-ai-provider', {
        ai_provider_id: titleConfig.ai_provider_id,
        model_id: titleConfig.model_id,
        acp_thought_level: titleConfig.acp_thought_level,
      }],
      ['/api/v1/config/settings/group-reply-ai-provider', {
        ai_provider_id: groupConfig.ai_provider_id,
        model_id: groupConfig.model_id,
        acp_thought_level: groupConfig.acp_thought_level,
      }],
      ['/api/v1/config/settings/im-session-ai-provider', imConfig],
    ];
    const errors: string[] = [];
    for (const [url, body] of requests) {
      try {
        const res = await fetch(url, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        await responseData(res);
      } catch (err) {
        errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (errors.length > 0) {
      setMessage({ type: 'error', text: errors.join('\n') });
    } else {
      setMessage({ type: 'success', text: t('common.saveSuccess') });
    }
    setSaving(false);
  };

  if (loading) {
    return <div className="account-settings"><section className="settings-section"><p>{t('common.loading')}</p></section></div>;
  }

  return (
    <div className="account-settings" data-testid="ai-provider-role-settings">
      <section className="settings-section">
        <h3 className="settings-section-title">{t('settings.general.aiProviderRoles')}</h3>

        {loadError && <div className="settings-message error" role="alert">{loadError}</div>}

        <RoleAIProviderSelector
          label={t('settings.general.titleGenerationAIProvider')}
          aiProviderPool={oneShotAIProviders}
          config={titleConfig}
          onChange={setTitleConfig}
        />

        <RoleAIProviderSelector
          label={t('settings.general.groupReplyAIProvider')}
          aiProviderPool={oneShotAIProviders}
          config={groupConfig}
          onChange={setGroupConfig}
        />

        <RoleAIProviderSelector
          label={t('settings.general.imSessionAIProvider')}
          aiProviderPool={aiProviders}
          config={imConfig}
          onChange={setIMConfig}
        />

        {message && (
          <div className={`settings-message ${message.type}`}>{message.text}</div>
        )}

        <div className="settings-btn-group">
          <button
            className="settings-btn settings-btn-primary"
            onClick={handleSave}
            disabled={saving}
            data-testid="ai-provider-role-save-button"
          >
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </section>
    </div>
  );
}
