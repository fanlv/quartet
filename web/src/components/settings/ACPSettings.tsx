import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { readAPIResponse } from '../../api/response';
import { useAuthPrincipal } from '../../auth';
import { AgentProxyBindingControl } from './AgentProxySettings';
import './ACPSettings.css';

interface EnvVar {
  key: string;
  value: string;
  enabled: boolean;
}

interface AgentOption {
  agent_id: string;
  type: string;
  env_key: string;
  display_name: string;
  installed: boolean;
  cli_executable_env?: string;
  cli_executable?: string;
}

interface AgentCatalogOption {
  agent_id: string;
  display_name: string;
  installed: boolean;
  cli_executable_env?: string;
  definition?: { bin?: string };
  historical_identifiers?: Array<{
    kind?: string;
    value?: string;
  }>;
}

type CLISource = 'installed' | 'bundled' | 'custom';

const BASE_DEFAULT_ENV_VARS: EnvVar[] = [
  { key: 'http_proxy', value: 'http://127.0.0.1:8890', enabled: false },
  { key: 'https_proxy', value: 'http://127.0.0.1:8890', enabled: false },
];

function cliSourceFor(agent?: AgentOption) {
  if (!agent?.cli_executable_env) return undefined;
  return { envKey: agent.cli_executable_env, executable: agent.cli_executable || agent.agent_id };
}

function defaultEnvVars(agent: AgentOption): EnvVar[] {
  const defaults = BASE_DEFAULT_ENV_VARS.map((env) => ({ ...env }));
  const cliSource = cliSourceFor(agent);
  if (cliSource) {
    defaults.unshift({ key: cliSource.envKey, value: '', enabled: false });
  }
  return defaults;
}

function mergeDefaultEnvVars(agent: AgentOption, saved: EnvVar[]): EnvVar[] {
  const merged = saved.map((env) => ({ ...env }));
  const cliSource = cliSourceFor(agent);
  if (cliSource && !merged.some((env) => env.key.trim() === cliSource.envKey)) {
    merged.unshift({ key: cliSource.envKey, value: '', enabled: false });
  }
  return merged;
}

export function ACPSettings() {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const [agents, setAgents] = useState<AgentOption[]>([]);
  const [activeAgent, setActiveAgent] = useState('');
  const [envMap, setEnvMap] = useState<Record<string, EnvVar[]>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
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
      const [agentRes, catalogRes, settingsRes] = await Promise.all([
        fetch('/api/v1/agent/list'),
        fetch('/api/v1/agent/catalog'),
        fetch('/api/v1/config/settings/get'),
      ]);
      const [agentData, catalogData, settingsData] = await Promise.all([
        readAPIResponse(agentRes),
        readAPIResponse(catalogRes),
        readAPIResponse(settingsRes),
      ]);

      if (!Array.isArray(agentData.agent_list)) {
        throw new Error('agent list response is missing agent_list');
      }
      if (!settingsData.settings || typeof settingsData.settings !== 'object') {
        throw new Error('settings response is missing settings');
      }
      if (!Array.isArray(catalogData.agents)) {
        throw new Error('agent catalog response is missing agents');
      }
      const agentList = agentData.agent_list as Array<{ agent_id: string; type: string; env_key?: string; display_name: string }>;
      const catalog = catalogData.agents as AgentCatalogOption[];
      const catalogByIdentifier = new Map<string, AgentCatalogOption>();
      for (const agent of catalog) {
        catalogByIdentifier.set(agent.agent_id, agent);
        for (const identifier of agent.historical_identifiers || []) {
          if (identifier.value) catalogByIdentifier.set(identifier.value, agent);
        }
      }
      const acpAgents: AgentOption[] = agentList.map((a) => ({
        ...(catalogByIdentifier.get(a.agent_id)?.cli_executable_env
          ? { cli_executable_env: catalogByIdentifier.get(a.agent_id)?.cli_executable_env }
          : {}),
        ...(catalogByIdentifier.get(a.agent_id)?.definition?.bin
          ? { cli_executable: catalogByIdentifier.get(a.agent_id)?.definition?.bin }
          : {}),
        agent_id: a.agent_id,
        type: a.type,
        env_key: a.env_key || a.type,
        display_name: a.display_name || catalogByIdentifier.get(a.agent_id)?.display_name || a.agent_id,
        installed: catalogByIdentifier.get(a.agent_id)?.installed ?? true,
      }));

      const settings = settingsData.settings as { acp_env_vars?: Record<string, EnvVar[]> };
      const savedVars: Record<string, Array<{ key: string; value: string; enabled: boolean }>> =
        settings.acp_env_vars && typeof settings.acp_env_vars === 'object'
          ? settings.acp_env_vars
          : {};

      const newEnvMap: Record<string, EnvVar[]> = {};
      for (const agent of acpAgents) {
        const envKey = agent.env_key || agent.type;
        const vars = savedVars[envKey] || savedVars[agent.type];
        if (vars && vars.length > 0) {
          newEnvMap[envKey] = mergeDefaultEnvVars(agent, vars.map((v) => ({
            key: v.key,
            value: v.value,
            enabled: v.enabled,
          })));
        } else {
          newEnvMap[envKey] = defaultEnvVars(agent);
        }
      }

      for (const [envKey, vars] of Object.entries(savedVars).sort(([left], [right]) => left.localeCompare(right))) {
        if (!newEnvMap[envKey]) {
          newEnvMap[envKey] = vars.map((v) => ({
            key: v.key,
            value: v.value,
            enabled: v.enabled,
          }));
          const catalogAgent = catalogByIdentifier.get(envKey);
          acpAgents.push({
            agent_id: catalogAgent?.agent_id || envKey,
            type: catalogAgent?.agent_id || envKey,
            env_key: envKey,
            display_name: catalogAgent?.display_name || envKey,
            installed: catalogAgent?.installed ?? false,
          });
        }
      }

      setAgents(acpAgents);
      setEnvMap(newEnvMap);
      if (acpAgents.length > 0) {
        setActiveAgent(acpAgents[0].env_key);
      }
    } catch (err) {
      setAgents([]);
      setActiveAgent('');
      setEnvMap({});
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const getEnvVars = (): EnvVar[] => envMap[activeAgent] || [{ key: '', value: '', enabled: true }];

  const updateEnvVars = (vars: EnvVar[]) => {
    setEnvMap((prev) => ({ ...prev, [activeAgent]: vars }));
  };

  const handleAdd = () => {
    updateEnvVars([...getEnvVars(), { key: '', value: '', enabled: true }]);
  };

  const handleRemove = (index: number) => {
    const updated = getEnvVars().filter((_, i) => i !== index);
    if (updated.length === 0) updated.push({ key: '', value: '', enabled: true });
    updateEnvVars(updated);
  };

  const handleChange = (index: number, field: 'key' | 'value', val: string) => {
    const updated = [...getEnvVars()];
    updated[index] = { ...updated[index], [field]: val };
    updateEnvVars(updated);
  };

  const handleToggle = (index: number) => {
    const updated = [...getEnvVars()];
    updated[index] = { ...updated[index], enabled: !updated[index].enabled };
    updateEnvVars(updated);
  };

  const handleCLISourceChange = (source: CLISource) => {
    const active = agents.find((agent) => agent.env_key === activeAgent);
    const cliSource = cliSourceFor(active);
    if (!cliSource) return;
    const updated = [...getEnvVars()];
    const index = updated.findIndex((env) => env.key.trim() === cliSource.envKey);
    const existingValue = index >= 0 ? updated[index].value : '';
    const next = {
      key: cliSource.envKey,
      value: source === 'bundled'
        ? ''
        : source === 'custom' && !existingValue
          ? cliSource.executable
          : existingValue,
      enabled: source !== 'installed',
    };
    if (index >= 0) updated[index] = next;
    else updated.unshift(next);
    updateEnvVars(updated);
  };

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);

    try {
      const active = agents.find((agent) => agent.env_key === activeAgent);
      if (!active) throw new Error(`Agent ${activeAgent} is not available`);
      const entries = getEnvVars()
        .filter((env) => env.key.trim())
        .map((env) => ({ key: env.key.trim(), value: env.value, enabled: env.enabled }));
      const res = await fetch(`/api/v1/config/settings/agent/${encodeURIComponent(active.agent_id)}/env`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries }),
      });
      const data = await readAPIResponse(res);
      const warning = typeof data.warning === 'string' ? data.warning : '';
      setMessage({
        type: warning ? 'error' : 'success',
        text: warning ? `${t('common.saveSuccess')}\n${warning}` : t('common.saveSuccess'),
      });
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
      <div className="account-settings" data-testid="acp-settings-load-error">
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

  if (agents.length === 0) {
    return (
      <div className="account-settings">
        <section className="settings-section">
          <h3 className="settings-section-title">{t('settings.acp.sectionTitle')}</h3>
          <p className="settings-section-desc">
            {t('settings.acp.noAgents')}
          </p>
        </section>
      </div>
    );
  }

  const currentVars = getEnvVars();
  const currentAgent = agents.find((agent) => agent.env_key === activeAgent);
  const cliSource = cliSourceFor(currentAgent);
  const cliSourceRadioName = `cli-source-${currentAgent?.agent_id || activeAgent}`;
  const cliOverride = cliSource
    ? currentVars.find((env) => env.key.trim() === cliSource.envKey)
    : undefined;
  const currentCLISource: CLISource = !cliOverride?.enabled
    ? 'installed'
    : cliOverride.value === ''
      ? 'bundled'
      : 'custom';

  return (
    <div className="account-settings">
      <section className="settings-section">
        <h3 className="settings-section-title">{t('settings.acp.sectionTitle')}</h3>
        <p className="settings-section-desc">
          {t('settings.acp.sectionDesc')}
        </p>

        <div className="acp-agent-tabs">
          {agents.map((agent) => (
            <button
              type="button"
              key={agent.env_key}
              className={`acp-agent-tab ${activeAgent === agent.env_key ? 'active' : ''}`}
              onClick={() => setActiveAgent(agent.env_key)}
              aria-pressed={activeAgent === agent.env_key}
            >
              <span>{agent.display_name}</span>
              {!agent.installed && (
                <span className="acp-agent-status">{t('settings.acp.uninstalled')}</span>
              )}
            </button>
          ))}
        </div>

        {currentAgent && principal?.permissions.includes('config.read') && (
          <AgentProxyBindingControl key={currentAgent.agent_id} agentID={currentAgent.agent_id}
            canWrite={principal.permissions.includes('config.write')} />
        )}

        {cliSource && (
          <fieldset className="acp-cli-source">
            <legend>{t('settings.acp.cliSource.title')}</legend>
            <p>{t('settings.acp.cliSource.description', { executable: cliSource.executable })}</p>
            <div className="acp-cli-source-options">
              <label className={`acp-cli-source-option ${currentCLISource === 'installed' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name={cliSourceRadioName}
                  checked={currentCLISource === 'installed'}
                  onChange={() => handleCLISourceChange('installed')}
                />
                <span>
                  <strong>{t('settings.acp.cliSource.installed')}</strong>
                  <small>{t('settings.acp.cliSource.installedDesc', { executable: cliSource.executable })}</small>
                </span>
              </label>
              <label className={`acp-cli-source-option ${currentCLISource === 'bundled' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name={cliSourceRadioName}
                  checked={currentCLISource === 'bundled'}
                  onChange={() => handleCLISourceChange('bundled')}
                />
                <span>
                  <strong>{t('settings.acp.cliSource.bundled')}</strong>
                  <small>{t('settings.acp.cliSource.bundledDesc')}</small>
                </span>
              </label>
              <label className={`acp-cli-source-option ${currentCLISource === 'custom' ? 'active' : ''}`}>
                <input
                  type="radio"
                  name={cliSourceRadioName}
                  checked={currentCLISource === 'custom'}
                  onChange={() => handleCLISourceChange('custom')}
                />
                <span>
                  <strong>{t('settings.acp.cliSource.custom')}</strong>
                  <small>{t('settings.acp.cliSource.customDesc', { variable: cliSource.envKey })}</small>
                </span>
              </label>
            </div>
          </fieldset>
        )}

        <div className="acp-env-list">
          {currentVars.map((env, index) => (
            <div key={index} className={`acp-env-row ${!env.enabled ? 'acp-env-disabled' : ''}`}>
              <label className="acp-env-toggle" title={env.enabled ? t('settings.acp.activeTooltip') : t('settings.acp.inactiveTooltip')}>
                <input
                  type="checkbox"
                  checked={env.enabled}
                  onChange={() => handleToggle(index)}
                />
                <span className="acp-env-toggle-slider"></span>
              </label>
              <input
                type="text"
                className="settings-input acp-env-key"
                value={env.key}
                onChange={(e) => handleChange(index, 'key', e.target.value)}
                placeholder={t('settings.acp.varKeyPlaceholder')}
              />
              <span className="acp-env-eq">=</span>
              <input
                type="text"
                className="settings-input acp-env-value"
                value={env.value}
                onChange={(e) => handleChange(index, 'value', e.target.value)}
                placeholder={t('settings.acp.varValuePlaceholder')}
              />
              <button
                className="settings-btn settings-btn-danger acp-env-remove"
                onClick={() => handleRemove(index)}
                title={t('common.delete')}
              >
                ✕
              </button>
            </div>
          ))}
        </div>

        <div style={{ marginTop: '12px' }}>
          <button className="settings-btn settings-btn-secondary" onClick={handleAdd}>
            {t('settings.acp.addEnvVar')}
          </button>
        </div>

        {message && (
          <div className={`settings-message ${message.type}`}>
            {message.text}
          </div>
        )}

        <div className="settings-btn-group">
          <button
            className="settings-btn settings-btn-primary"
            onClick={handleSave}
            disabled={saving}
            data-testid="acp-settings-save-button"
          >
            {saving ? t('common.saving') : t('common.save')}
          </button>
        </div>
      </section>
    </div>
  );
}
