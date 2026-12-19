import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { isImageUrl, resolveIconSrc } from '../../utils/url';
import { clearDeletedAIProviderLocalPreferences } from '../../utils/agent';
import { AIProviderAuthenticationPanel } from './AIProviderAuthenticationPanel';
import './AIProviderInstallSettings.css';

interface InstallStepResult {
  display: string;
  stdout: string;
  stderr: string;
  exit_code: number;
  timed_out: boolean;
  error?: string;
  duration_ms: number;
}

interface InstallResult {
  ai_provider_id: string;
  steps: InstallStepResult[];
  installed: boolean;
  install_error?: string;
  validation?: { ok: boolean; error?: string; authentication_required?: boolean };
}

type InstallAction = 'install' | 'upgrade' | 'uninstall';

interface AIProviderVersionComponent {
  name: string;
  kind: 'npm' | 'binary';
  current_version?: string;
  latest_version?: string;
  update_available: boolean;
  error?: string;
}

interface AIProviderVersionInfo {
  ai_provider_id: string;
  components: AIProviderVersionComponent[];
  update_available: boolean;
  upgrade_supported: boolean;
  executable_path?: string;
  upgrade_commands?: string[];
  upgrade_instructions?: string;
}

interface RuntimeDefinition {
  bin: string;
  acp_program: string;
  acp_args: string[];
}

interface CatalogAIProvider {
  ai_provider_id: string;
  source: 'builtin' | 'custom';
  display_name: string;
  icon_url: string;
  definition: RuntimeDefinition;
  supports_headless_print: boolean;
  deprecated: boolean;
  lifecycle: string;
  current_revision?: string;
  install_method?: string;
  install_commands?: string[];
  uninstall_commands?: string[];
  install_instructions?: string;
  auto_installable?: boolean;
  auto_uninstallable?: boolean;
  installed: boolean;
  availability: string;
  availability_error?: string;
  last_validation_status?: string;
  last_validation_error?: string;
  last_validation_at?: number;
  delete_error?: string;
  refreshing?: boolean;
}

interface CustomFormState {
  aiProviderId?: string;
  restore?: boolean;
  displayName: string;
  iconUrl: string;
  bin: string;
  acpProgram: string;
  argsText: string;
  supportsHeadlessPrint: boolean;
  environmentText: string;
}

interface DeleteImpact {
  ai_provider_id: string;
  cleared_settings: string[];
  retained_workflows: string[];
  retained_schedules: string[];
  retained_jobs: string[];
  retained_sessions: string[];
  blocking_job_ids: string[];
}

interface DeleteStopResult {
  job_id: string;
  graph_run_id?: string;
  stopped: boolean;
  error?: string;
}

interface DeleteResult {
  status: string;
  stop_results?: DeleteStopResult[];
  impact: DeleteImpact;
}

interface ValidationFeedback {
  status: 'checking' | 'success' | 'warning' | 'error';
  message: string;
}

interface InstallRequestFailure {
  action: InstallAction;
  kind: 'busy' | 'error';
  detail: string;
}

interface BatchUpgradeProgress {
  completed: number;
  total: number;
  currentAIProviderId: string;
  currentAIProviderName: string;
}

type InstallRequestOutcome = 'result' | 'error' | 'conflict';

interface ParsedVersionResponse {
  aiProviders: AIProviderVersionInfo[];
  checkedAt: number;
}

interface ResponseShapeIssue {
  key: string;
  values?: Record<string, unknown>;
}

class ResponseError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ResponseError';
    this.status = status;
  }
}

const emptyCustomForm: CustomFormState = {
  displayName: '',
  iconUrl: '',
  bin: '',
  acpProgram: '',
  argsText: '',
  supportsHeadlessPrint: false,
  environmentText: '',
};

const prioritizedCatalogAIProviderIds = ['claude', 'codex', 'codebuddy', 'opencode', 'qoderclicn'];

function prioritizeCatalogAIProviders(aiProviders: CatalogAIProvider[]): CatalogAIProvider[] {
  const priority = new Map(prioritizedCatalogAIProviderIds.map((aiProviderId, index) => [aiProviderId, index]));
  return aiProviders
    .map((aiProvider, index) => ({ aiProvider, index }))
    .sort((left, right) => {
      const leftPriority = priority.get(left.aiProvider.ai_provider_id);
      const rightPriority = priority.get(right.aiProvider.ai_provider_id);
      if (leftPriority !== undefined || rightPriority !== undefined) {
        return (leftPriority ?? prioritizedCatalogAIProviderIds.length)
          - (rightPriority ?? prioritizedCatalogAIProviderIds.length);
      }
      return left.index - right.index;
    })
    .map(({ aiProvider }) => aiProvider);
}

type JSONResponseParser<T> = (
  data: Record<string, unknown>,
  context: string,
  raw: string,
) => T;

async function readResponse<T = Record<string, unknown>>(
  t: TFunction,
  res: Response,
  method = 'GET',
  requestURL = res.url,
  parse?: JSONResponseParser<T>,
): Promise<T> {
  const context = `${method} ${requestURL}\nHTTP ${res.status}`;
  const raw = await res.text().catch((err) => {
    throw new ResponseError(res.status, `${context}\n\n${t('settings.aiProviders.diagnostics.readResponseFailed', {
      error: String(err),
    })}`);
  });
  let data: Record<string, unknown> | null = null;
  if (raw) {
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      throw new ResponseError(res.status, `${context}\n\n${t('settings.aiProviders.diagnostics.invalidJSONResponse', {
        error: String(err),
      })}\n\n${raw}`);
    }
  }
  if (!res.ok || data?.code !== 0) {
    throw new ResponseError(res.status, `${context}\n\n${raw || t('settings.aiProviders.diagnostics.emptyResponseBody')}`);
  }
  const responseData = data as Record<string, unknown>;
  return parse ? parse(responseData, context, raw) : responseData as T;
}

async function requestJSON<T = Record<string, unknown>>(
  t: TFunction,
  url: string,
  init?: RequestInit,
  parse?: JSONResponseParser<T>,
): Promise<T> {
  const method = init?.method || 'GET';
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    throw new ResponseError(0, `${method} ${url}\n\n${String(err)}`);
  }
  return readResponse(t, response, method, url, parse);
}

function toInstallRequestFailure(err: unknown, action: InstallAction): InstallRequestFailure {
  return {
    action,
    kind: err instanceof ResponseError && err.status === 409 ? 'busy' : 'error',
    detail: err instanceof Error ? err.message : String(err),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidResponseShape(
  t: TFunction,
  context: string,
  raw: string,
  issue: ResponseShapeIssue,
): Error {
  return new Error(`${context}\n\n${t('settings.aiProviders.diagnostics.invalidResponseShape', {
    reason: t(issue.key, issue.values),
  })}\n\n${raw || t('settings.aiProviders.diagnostics.emptyResponseBody')}`);
}

function hasOptionalString(record: Record<string, unknown>, key: string): boolean {
  return !(key in record) || typeof record[key] === 'string';
}

function hasOptionalBoolean(record: Record<string, unknown>, key: string): boolean {
  return !(key in record) || typeof record[key] === 'boolean';
}

function isCatalogAIProvider(value: unknown): value is CatalogAIProvider {
  if (!isRecord(value) || !isRecord(value.definition)) return false;
  const definition = value.definition;
  return typeof value.ai_provider_id === 'string'
    && value.ai_provider_id.trim() !== ''
    && (value.source === 'builtin' || value.source === 'custom')
    && typeof value.display_name === 'string'
    && typeof value.icon_url === 'string'
    && typeof definition.bin === 'string'
    && typeof definition.acp_program === 'string'
    && Array.isArray(definition.acp_args)
    && definition.acp_args.every((arg) => typeof arg === 'string')
    && typeof value.supports_headless_print === 'boolean'
    && typeof value.deprecated === 'boolean'
    && typeof value.lifecycle === 'string'
    && typeof value.installed === 'boolean'
    && typeof value.availability === 'string'
    && hasOptionalString(value, 'current_revision')
    && hasOptionalString(value, 'install_method')
    && (!('install_commands' in value)
      || (Array.isArray(value.install_commands) && value.install_commands.every((command) => typeof command === 'string')))
    && (!('uninstall_commands' in value)
      || (Array.isArray(value.uninstall_commands) && value.uninstall_commands.every((command) => typeof command === 'string')))
    && hasOptionalString(value, 'install_instructions')
    && hasOptionalBoolean(value, 'auto_installable')
    && hasOptionalBoolean(value, 'auto_uninstallable')
    && hasOptionalString(value, 'availability_error')
    && hasOptionalString(value, 'last_validation_status')
    && hasOptionalString(value, 'last_validation_error')
    && (!('last_validation_at' in value)
      || (typeof value.last_validation_at === 'number' && Number.isFinite(value.last_validation_at)))
    && hasOptionalString(value, 'delete_error')
    && hasOptionalBoolean(value, 'refreshing');
}

function normalizeCatalogAIProvider(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.definition) || value.definition.acp_args !== null) {
    return value;
  }
  return {
    ...value,
    definition: {
      ...value.definition,
      acp_args: [],
    },
  };
}

function readCatalogAIProviders(
  t: TFunction,
  data: Record<string, unknown>,
  context: string,
  raw: string,
  listShapeKey: string,
): CatalogAIProvider[] {
  if (!Array.isArray(data.aiProviders)) {
    throw invalidResponseShape(t, context, raw, { key: listShapeKey });
  }
  const aiProviders = data.aiProviders.map(normalizeCatalogAIProvider);
  if (!aiProviders.every(isCatalogAIProvider)) {
    throw invalidResponseShape(t, context, raw, {
      key: 'settings.aiProviders.diagnostics.shape.catalogAIProviderFields',
    });
  }
  return aiProviders;
}

function isVersionComponent(value: unknown): value is AIProviderVersionComponent {
  return isRecord(value)
    && typeof value.name === 'string'
    && (value.kind === 'npm' || value.kind === 'binary')
    && typeof value.update_available === 'boolean'
    && hasOptionalString(value, 'current_version')
    && hasOptionalString(value, 'latest_version')
    && hasOptionalString(value, 'error');
}

function isVersionInfo(value: unknown): value is AIProviderVersionInfo {
  return isRecord(value)
    && typeof value.ai_provider_id === 'string'
    && value.ai_provider_id.trim() !== ''
    && Array.isArray(value.components)
    && value.components.every(isVersionComponent)
    && typeof value.update_available === 'boolean'
    && typeof value.upgrade_supported === 'boolean'
    && hasOptionalString(value, 'executable_path')
    && hasOptionalString(value, 'upgrade_instructions')
    && (!('upgrade_commands' in value)
      || (Array.isArray(value.upgrade_commands) && value.upgrade_commands.every((command) => typeof command === 'string')));
}

function readVersionResponse(
  t: TFunction,
  data: Record<string, unknown>,
  context: string,
  raw: string,
): ParsedVersionResponse {
  if (!Array.isArray(data.aiProviders)) {
    throw invalidResponseShape(t, context, raw, {
      key: 'settings.aiProviders.diagnostics.shape.versionsAIProvidersArray',
    });
  }
  if (!data.aiProviders.every((item) => isRecord(item))) {
    throw invalidResponseShape(t, context, raw, {
      key: 'settings.aiProviders.diagnostics.shape.versionAIProviderFields',
    });
  }
  if (!data.aiProviders.every((item) => Array.isArray(item.components) && item.components.every(isVersionComponent))) {
    throw invalidResponseShape(t, context, raw, {
      key: 'settings.aiProviders.diagnostics.shape.versionComponentFields',
    });
  }
  const aiProviders: AIProviderVersionInfo[] = [];
  for (const item of data.aiProviders) {
    if (!isVersionInfo(item)) {
      throw invalidResponseShape(t, context, raw, {
        key: 'settings.aiProviders.diagnostics.shape.versionAIProviderFields',
      });
    }
    aiProviders.push(item);
  }
  if ('checked_at' in data && (typeof data.checked_at !== 'number' || !Number.isFinite(data.checked_at))) {
    throw invalidResponseShape(t, context, raw, {
      key: 'settings.aiProviders.diagnostics.shape.versionsCheckedAtNumber',
    });
  }
  return {
    aiProviders,
    checkedAt: typeof data.checked_at === 'number' ? data.checked_at : Date.now(),
  };
}

function readInstallResult(
  t: TFunction,
  data: Record<string, unknown>,
  expectedAIProviderId: string,
  action: InstallAction,
  context: string,
  raw: string,
): InstallResult {
  const result = data.result;
  let issue: ResponseShapeIssue | null = null;
  if (!isRecord(result)) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeResultObject' };
  } else if (!Array.isArray(result.steps)) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeStepsArray' };
  } else if (typeof result.installed !== 'boolean') {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeInstalledBoolean' };
  } else if (!result.steps.every((step) => isRecord(step))) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeStepObjects' };
  } else if (typeof result.ai_provider_id !== 'string' || result.ai_provider_id.trim() === '') {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeAIProviderIdNonEmpty' };
  } else if (result.ai_provider_id !== expectedAIProviderId) {
    issue = {
      key: 'settings.aiProviders.diagnostics.shape.upgradeAIProviderIdMismatch',
      values: { aiProviderId: JSON.stringify(expectedAIProviderId) },
    };
  } else if ('install_error' in result && typeof result.install_error !== 'string') {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeInstallErrorString' };
  } else if (!result.steps.every((step) => (
    typeof step.display === 'string'
      && typeof step.stdout === 'string'
      && typeof step.stderr === 'string'
      && Number.isInteger(step.exit_code)
      && typeof step.timed_out === 'boolean'
      && typeof step.duration_ms === 'number'
      && Number.isInteger(step.duration_ms)
      && step.duration_ms >= 0
      && (!('error' in step) || typeof step.error === 'string')
  ))) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeStepFields' };
  } else if ('validation' in result && (
    !isRecord(result.validation)
      || typeof result.validation.ok !== 'boolean'
      || !hasOptionalString(result.validation, 'error')
      || !hasOptionalBoolean(result.validation, 'authentication_required')
  )) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeValidationShape' };
  }
  if (issue) {
    throw invalidResponseShape(t, context, raw, {
      ...issue,
      values: { ...issue.values, action: t('settings.aiProviders.request.action.' + action) },
    });
  }
  return result as unknown as InstallResult;
}

// AIProviderInstallSettings manages the full AI Provider catalog, checks installed
// component versions and runs catalog-controlled install/upgrade flows. The
// backend only accepts an ai_provider_id; complete step output, recheck and
// validation results remain visible in the UI.
export function AIProviderInstallSettings({ onOpenCodexAccounts }: { onOpenCodexAccounts?: () => void }) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<CatalogAIProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [hasLoadedCatalog, setHasLoadedCatalog] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [catalogRefreshError, setCatalogRefreshError] = useState('');
  // Which AI Provider is currently running an install or uninstall flow. The backend
  // serializes both under one lock, so all install/uninstall buttons disable
  // while any one runs.
  const [installBusy, setInstallBusy] = useState<{ id: string; action: InstallAction } | null>(null);
  // Results survive the catalog refresh so the user can still inspect the full
  // step output after the card's button state flips.
  const [results, setResults] = useState<Record<string, { action: InstallAction; result: InstallResult }>>({});
  const [requestErrors, setRequestErrors] = useState<Record<string, InstallRequestFailure | undefined>>({});
  const [form, setForm] = useState<CustomFormState | null>(null);
  const [managementPending, setManagementPending] = useState('');
  const [managementMessage, setManagementMessage] = useState('');
  const [authenticationAIProvider, setAuthenticationAIProvider] = useState<CatalogAIProvider | null>(null);
  const authRequest = useCallback((url: string, init?: RequestInit) => requestJSON(t, url, init), [t]);
  const [deleteResult, setDeleteResult] = useState<DeleteResult | null>(null);
  const [revisionMap, setRevisionMap] = useState<Record<string, Array<{ revision: string; definition: RuntimeDefinition }>>>({});
  const [validationFeedback, setValidationFeedback] = useState<Record<string, ValidationFeedback>>({});
  const [versions, setVersions] = useState<Record<string, AIProviderVersionInfo>>({});
  const [versionChecking, setVersionChecking] = useState(false);
  const [versionError, setVersionError] = useState('');
  const [versionsCheckedAt, setVersionsCheckedAt] = useState<number | null>(null);
  const [batchUpgrade, setBatchUpgrade] = useState<BatchUpgradeProgress | null>(null);
  const [expandedAIProviderId, setExpandedAIProviderId] = useState('');
  const [search, setSearch] = useState('');
  const [showMoreProviders, setShowMoreProviders] = useState<boolean | null>(null);
  const batchUpgradeRunningRef = useRef(false);
  const installActionRunningRef = useRef(false);
  const catalogRequest = useRef(0);
  const versionRequest = useRef(0);

  const loadData = useCallback(async (showLoading = true, preserveContentOnError = false) => {
    const request = ++catalogRequest.current;
    setLoading(showLoading);
    if (preserveContentOnError) {
      setCatalogRefreshError('');
    } else {
      setLoadError('');
    }
    try {
      const [catalogData, deletedData] = await Promise.all([
        requestJSON(t, '/api/v1/ai-provider/catalog', undefined, (data, context, raw) => (
          readCatalogAIProviders(t, data, context, raw, 'settings.aiProviders.diagnostics.shape.catalogAIProvidersArray')
        )),
        requestJSON(t, '/api/v1/ai-provider/catalog/deleted', undefined, (data, context, raw) => (
          readCatalogAIProviders(t, data, context, raw, 'settings.aiProviders.diagnostics.shape.catalogDeletedAIProvidersArray')
        )),
      ]);
      if (request !== catalogRequest.current) return;
      setCatalog(prioritizeCatalogAIProviders([...catalogData, ...deletedData]));
      setHasLoadedCatalog(true);
      setCatalogRefreshError('');
    } catch (err) {
      if (request !== catalogRequest.current) return;
      if (preserveContentOnError) {
        setCatalogRefreshError(err instanceof Error ? err.message : String(err));
      } else {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (request === catalogRequest.current) setLoading(false);
    }
  }, [t]);

  const loadVersions = useCallback(async (force = false) => {
    const request = ++versionRequest.current;
    setVersionChecking(true);
    setVersionError('');
    try {
      const query = force ? '?force=1' : '';
      const url = `/api/v1/ai-provider/versions${query}`;
      const data = await requestJSON(t, url, undefined, (response, context, raw) => (
        readVersionResponse(t, response, context, raw)
      ));
      if (request !== versionRequest.current) return;
      setVersions(Object.fromEntries(data.aiProviders.map((item) => [item.ai_provider_id, item])));
      setVersionsCheckedAt(data.checkedAt);
    } catch (err) {
      if (request !== versionRequest.current) return;
      setVersions({});
      setVersionsCheckedAt(null);
      setVersionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === versionRequest.current) setVersionChecking(false);
    }
  }, [t]);

  useEffect(() => {
    void loadData();
    void loadVersions();
    return () => {
      catalogRequest.current += 1;
      versionRequest.current += 1;
    };
  }, [loadData, loadVersions]);

  const installedProviders = catalog.filter((aiProvider) => aiProvider.installed && aiProvider.lifecycle === 'active' && !aiProvider.deprecated);
  const installedIds = new Set(installedProviders.map((aiProvider) => aiProvider.ai_provider_id));
  const otherProviders = catalog.filter((aiProvider) => !installedIds.has(aiProvider.ai_provider_id));
  const query = search.trim().toLowerCase();
  const moreProvidersExpanded = showMoreProviders ?? installedProviders.length === 0;
  const discoveredProviders = query
    ? [...installedProviders, ...otherProviders].filter((aiProvider) =>
        [aiProvider.display_name, aiProvider.ai_provider_id, aiProvider.definition.bin, aiProvider.definition.acp_program]
          .some((value) => value.toLowerCase().includes(query)),
      )
    : installedProviders;
  const operationPending = !!(installBusy || batchUpgrade || managementPending || form || authenticationAIProvider);
  const canUpgrade = (aiProvider: CatalogAIProvider) => {
    const version = versions[aiProvider.ai_provider_id];
    return installedIds.has(aiProvider.ai_provider_id) && aiProvider.source === 'builtin'
      && version?.update_available === true && version.upgrade_supported === true;
  };
  const batchUpgradeCandidates = installedProviders.filter(canUpgrade);

  const refreshDirectory = async () => {
    await Promise.all([loadData(false, true), loadVersions(true)]);
  };

  const revalidate = async (aiProvider: CatalogAIProvider) => {
    const id = aiProvider.ai_provider_id;
    if (operationPending || installActionRunningRef.current || batchUpgradeRunningRef.current) return;
    setManagementPending(id);
    setValidationFeedback((current) => ({ ...current, [id]: {
      status: 'checking', message: t('settings.aiProviders.checkInProgress'),
    } }));
    try {
      const data = await authRequest('/api/v1/ai-provider/' + encodeURIComponent(id) + '/revalidate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: aiProvider.current_revision || '' }),
      });
      const validation = data.validation;
      if (!isRecord(validation) || typeof validation.success !== 'boolean') {
        throw new Error(JSON.stringify(data, null, 2));
      }
      const warning = typeof data.warning === 'string' ? data.warning : '';
      const feedback: ValidationFeedback | undefined = warning
        ? { status: 'warning', message: warning }
        : validation.success ? { status: 'success', message: t('settings.aiProviders.checkSucceeded') } : undefined;
      setValidationFeedback((current) => {
        const next = { ...current };
        if (feedback) next[id] = feedback;
        else delete next[id];
        return next;
      });
      window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed', { detail: { aiProviderId: id } }));
    } catch (err) {
      setValidationFeedback((current) => ({ ...current, [id]: {
        status: 'error', message: err instanceof Error ? err.message : String(err),
      } }));
    } finally {
      await loadData(false, true);
      setManagementPending('');
    }
  };

  const openCustomForm = (aiProvider?: CatalogAIProvider, restore = false) => {
    if (installActionRunningRef.current || batchUpgradeRunningRef.current || installBusy !== null || batchUpgrade !== null || managementPending !== '') return;
    setManagementMessage('');
    setForm(aiProvider ? {
      aiProviderId: aiProvider.ai_provider_id,
      restore,
      displayName: aiProvider.display_name,
      iconUrl: aiProvider.icon_url,
      bin: aiProvider.definition.bin,
      acpProgram: aiProvider.definition.acp_program,
      argsText: aiProvider.definition.acp_args.join('\n'),
      supportsHeadlessPrint: aiProvider.supports_headless_print,
      environmentText: '',
    } : { ...emptyCustomForm });
  };

  const submitCustom = async () => {
    if (!form || installActionRunningRef.current || batchUpgradeRunningRef.current || batchUpgrade !== null || installBusy !== null || managementPending !== '') return;
    setManagementPending(form.aiProviderId || 'create');
    setManagementMessage('');
    try {
      const canEditEnvironment = !form.aiProviderId || form.restore;
      const environment = canEditEnvironment
        ? form.environmentText.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
            const separator = line.indexOf('=');
            if (separator < 1) throw new Error(`Invalid environment entry: ${line}`);
            return { key: line.slice(0, separator).trim(), value: line.slice(separator + 1), enabled: true };
          })
        : undefined;
      const body = {
        display_name: form.displayName,
        icon_url: form.iconUrl,
        supports_headless_print: form.supportsHeadlessPrint,
        definition: {
          bin: form.bin,
          acp_program: form.acpProgram,
          acp_args: form.argsText
            .split('\n')
            .map((value) => value.endsWith('\r') ? value.slice(0, -1) : value)
            .filter((value) => value !== ''),
        },
        ...(environment ? { environment } : {}),
      };
      const url = !form.aiProviderId
        ? '/api/v1/ai-provider/custom'
        : form.restore
          ? `/api/v1/ai-provider/custom/${encodeURIComponent(form.aiProviderId)}/restore`
          : `/api/v1/ai-provider/custom/${encodeURIComponent(form.aiProviderId)}`;
      const data = await requestJSON(t, url, {
        method: !form.aiProviderId || form.restore ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      setForm(null);
      setManagementMessage(
        typeof data.warning === 'string' && data.warning
          ? `${t('common.saveSuccess')}\n${data.warning}`
          : t('common.saveSuccess'),
      );
      window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed', {
        detail: { aiProviderId: form.aiProviderId },
      }));
      await loadData();
      await loadVersions(true);
    } catch (err) {
      setManagementMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setManagementPending('');
    }
  };

  const loadRevisions = async (aiProviderId: string) => {
    if (revisionMap[aiProviderId]) return;
    try {
      const url = `/api/v1/ai-provider/catalog/${encodeURIComponent(aiProviderId)}`;
      const data = await requestJSON(t, url);
      setRevisionMap((current) => ({
        ...current,
        [aiProviderId]: Array.isArray(data.revisions) ? data.revisions : [],
      }));
    } catch (err) {
      setManagementMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const deleteCustom = async (aiProvider: CatalogAIProvider, force = false) => {
    setManagementPending(aiProvider.ai_provider_id);
    setManagementMessage('');
    setDeleteResult(null);
    try {
      const impactURL = `/api/v1/ai-provider/custom/${encodeURIComponent(aiProvider.ai_provider_id)}/delete-impact`;
      const impactData = await requestJSON(t, impactURL);
      const impact = impactData.impact as DeleteImpact;
      const lines = [
        force
          ? t('settings.aiProviders.forceDeleteConfirm', { name: aiProvider.display_name })
          : t('settings.aiProviders.deleteConfirm', { name: aiProvider.display_name }),
        '',
        t('settings.aiProviders.deleteImpact.cleared', {
          value: impact.cleared_settings.length > 0 ? impact.cleared_settings.join(', ') : t('common.none'),
        }),
        t('settings.aiProviders.deleteImpact.workflows', { value: impact.retained_workflows.join(', ') || t('common.none') }),
        t('settings.aiProviders.deleteImpact.schedules', { value: impact.retained_schedules.join(', ') || t('common.none') }),
        t('settings.aiProviders.deleteImpact.jobs', { value: impact.retained_jobs.join(', ') || t('common.none') }),
        t('settings.aiProviders.deleteImpact.sessions', { value: impact.retained_sessions.join(', ') || t('common.none') }),
        t('settings.aiProviders.deleteImpact.blocking', { value: impact.blocking_job_ids.join(', ') || t('common.none') }),
      ];
      if (!window.confirm(lines.join('\n'))) return;
      setCatalog((current) => current.map((item) => (
        item.ai_provider_id === aiProvider.ai_provider_id
          ? { ...item, lifecycle: 'deleting', availability: 'deleting' }
          : item
      )));
      setManagementMessage(t('settings.aiProviders.deleteProgress'));
      const deleteURL = `/api/v1/ai-provider/custom/${encodeURIComponent(aiProvider.ai_provider_id)}/delete`;
      const resultData = await requestJSON(t, deleteURL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      setDeleteResult(resultData.result as DeleteResult);
      setManagementMessage(t('settings.aiProviders.deleteSuccess'));
      window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed', {
        detail: { aiProviderId: aiProvider.ai_provider_id },
      }));
      clearDeletedAIProviderLocalPreferences(aiProvider.ai_provider_id);
      await loadData();
      await loadVersions(true);
    } catch (err) {
      setManagementMessage(err instanceof Error ? err.message : String(err));
      await loadData();
    } finally {
      setManagementPending('');
    }
  };

  const upgradeChanges = (aiProvider: CatalogAIProvider) => {
    const version = versions[aiProvider.ai_provider_id];
    const components = version?.components
      .filter((component) => component.update_available)
      .map((component) => component.name + ': ' + (component.current_version || '?') + ' → ' + (component.latest_version || '?')) ?? [];
    return [...components, ...(version?.upgrade_commands ?? [])].join('\n');
  };

  const runInstallRequest = async (id: string, action: InstallAction): Promise<InstallRequestOutcome> => {
    setRequestErrors((prev) => ({ ...prev, [id]: undefined }));
    setResults((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    const url = '/api/v1/ai-provider/' + (action === 'install' ? 'install' : encodeURIComponent(id) + '/' + action);
    try {
      const result = await requestJSON(t, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'install' ? { ai_provider_id: id } : {}),
      }, (data, context, raw) => readInstallResult(t, data, id, action, context, raw));
      setResults((prev) => ({ ...prev, [id]: { action, result } }));
      return 'result';
    } catch (err) {
      setRequestErrors((prev) => ({ ...prev, [id]: toInstallRequestFailure(err, action) }));
      return err instanceof ResponseError && err.status === 409 ? 'conflict' : 'error';
    }
  };

  const runAction = async (aiProvider: CatalogAIProvider, action: InstallAction, confirmed = false) => {
    if (installActionRunningRef.current || batchUpgradeRunningRef.current || operationPending) return;
    if (action !== 'install' && !installedIds.has(aiProvider.ai_provider_id)) return;
    if (action === 'upgrade') {
      if (versionChecking || !canUpgrade(aiProvider)) return;
      if (!confirmed && !window.confirm(t('settings.aiProviders.version.upgradeConfirm', {
        name: aiProvider.display_name,
        changes: upgradeChanges(aiProvider),
      }))) return;
    }
    if (action === 'uninstall' && !window.confirm(t('settings.aiProviders.uninstallConfirm', {
      name: aiProvider.display_name,
      commands: (aiProvider.uninstall_commands || []).join('\n'),
    }))) return;

    installActionRunningRef.current = true;
    setInstallBusy({ id: aiProvider.ai_provider_id, action });
    try {
      const outcome = await runInstallRequest(aiProvider.ai_provider_id, action);
      await refreshDirectory();
      if (outcome === 'result') {
        window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed', {
          detail: { aiProviderId: aiProvider.ai_provider_id },
        }));
      }
    } finally {
      setInstallBusy(null);
      installActionRunningRef.current = false;
    }
  };

  const upgradeAll = async () => {
    const candidates = [...batchUpgradeCandidates];
    if (batchUpgradeRunningRef.current || installActionRunningRef.current || candidates.length === 0 || versionChecking || operationPending) return;
    batchUpgradeRunningRef.current = true;

    const summary = candidates.map((aiProvider) => {
      const changes = upgradeChanges(aiProvider)
        .split('\n')
        .filter(Boolean)
        .map((change) => `  ${change}`)
        .join('\n');
      return `${aiProvider.display_name} (${aiProvider.ai_provider_id})${changes ? `\n${changes}` : ''}`;
    }).join('\n\n');
    if (!window.confirm(t('settings.aiProviders.version.upgradeAllConfirm', {
      count: candidates.length,
      aiProviders: summary,
    }))) {
      batchUpgradeRunningRef.current = false;
      return;
    }

    setBatchUpgrade({
      completed: 0,
      total: candidates.length,
      currentAIProviderId: candidates[0].ai_provider_id,
      currentAIProviderName: candidates[0].display_name,
    });
    try {
      for (let index = 0; index < candidates.length; index += 1) {
        const aiProvider = candidates[index];
        setInstallBusy({ id: aiProvider.ai_provider_id, action: 'upgrade' });
        setBatchUpgrade({
          completed: index,
          total: candidates.length,
          currentAIProviderId: aiProvider.ai_provider_id,
          currentAIProviderName: aiProvider.display_name,
        });
        const outcome = await runInstallRequest(aiProvider.ai_provider_id, 'upgrade');
        setBatchUpgrade({
          completed: index + 1,
          total: candidates.length,
          currentAIProviderId: aiProvider.ai_provider_id,
          currentAIProviderName: aiProvider.display_name,
        });
        if (outcome === 'conflict') break;
      }
    } finally {
      try {
        await refreshDirectory();
        window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed'));
      } finally {
        setInstallBusy(null);
        setBatchUpgrade(null);
        batchUpgradeRunningRef.current = false;
      }
    }
  };

  const dismissRequestError = (aiProviderId: string) => {
    setRequestErrors((prev) => ({ ...prev, [aiProviderId]: undefined }));
  };

  const dismissResult = (aiProviderId: string) => {
    setResults((prev) => {
      const next = { ...prev };
      delete next[aiProviderId];
      return next;
    });
  };

  const toggleAIProviderDetails = (id: string) => {
    setExpandedAIProviderId((current) => current === id ? '' : id);
  };

  const renderIcon = (icon: string) =>
    isImageUrl(icon) ? (
      <img src={resolveIconSrc(icon)} alt="" className="ai-provider-install-icon" referrerPolicy="no-referrer" />
    ) : (
      <span className="ai-provider-install-icon ai-provider-install-icon-emoji">{icon}</span>
    );

  const renderResult = (aiProviderId: string, action: InstallAction, result: InstallResult) => {
    const aiProviderName = catalog.find((aiProvider) => aiProvider.ai_provider_id === aiProviderId)?.display_name || aiProviderId;
    const stepsSucceeded = !result.install_error
      && result.steps.every((step) => step.exit_code === 0 && !step.error && !step.timed_out);
    const ok = action === 'uninstall'
      ? !result.installed && stepsSucceeded
      : result.installed && stepsSucceeded && result.validation?.ok;
    const summaryKey = action === 'uninstall'
      ? (ok ? 'settings.aiProviders.result.uninstallSuccess' : 'settings.aiProviders.result.uninstallFailed')
      : action === 'upgrade'
        ? ok
          ? 'settings.aiProviders.result.upgradeSuccess'
          : result.installed && stepsSucceeded
            ? 'settings.aiProviders.result.upgradeValidationFailed'
            : 'settings.aiProviders.result.upgradeFailed'
      : ok
        ? 'settings.aiProviders.result.success'
        : result.validation?.authentication_required
          ? 'settings.aiProviders.result.authenticationRequired'
          : result.installed && stepsSucceeded
            ? 'settings.aiProviders.result.validationFailed'
            : 'settings.aiProviders.result.failed';
    return (
      <div
        key={aiProviderId}
        className={`ai-provider-install-result ${ok ? `success ${action}` : 'failure'}`}
        role={ok ? 'status' : 'alert'}
        aria-live={ok ? 'polite' : 'assertive'}
      >
        <div className="ai-provider-install-result-header">
          <span>{aiProviderName} · {t(summaryKey)}</span>
          <button className="ai-provider-install-result-dismiss" onClick={() => dismissResult(aiProviderId)}>×</button>
        </div>
        <details className="ai-provider-install-result-details">
          <summary>{t('settings.aiProviders.result.details')}</summary>
          {result.steps.map((step, i) => (
            <div key={i} className="ai-provider-install-step">
              <div className="ai-provider-install-step-title">
                <code>{step.display}</code>
                <span className="ai-provider-install-step-meta">
                  {t('settings.aiProviders.result.exitCode')}: {step.exit_code}
                  {step.timed_out ? ` · ${t('settings.aiProviders.result.timedOut')}` : ''}
                  {` · ${(step.duration_ms / 1000).toFixed(1)}s`}
                </span>
              </div>
              {step.error && <pre className="ai-provider-install-output error">{step.error}</pre>}
              {step.stdout && <pre className="ai-provider-install-output">{step.stdout}</pre>}
              {step.stderr && <pre className="ai-provider-install-output error">{step.stderr}</pre>}
            </div>
          ))}
          {result.install_error && (
            <div className="ai-provider-install-step">
              <div className="ai-provider-install-step-title">{t('settings.aiProviders.result.recheck')}</div>
              <pre className="ai-provider-install-output error">{result.install_error}</pre>
            </div>
          )}
          {result.validation && (
            <div className="ai-provider-install-step">
              <div className="ai-provider-install-step-title">
                {t('settings.aiProviders.result.validation')}: {result.validation.ok ? 'OK' : t('settings.aiProviders.result.failed')}
              </div>
              {result.validation.error && <pre className="ai-provider-install-output error">{result.validation.error}</pre>}
            </div>
          )}
        </details>
      </div>
    );
  };

  const renderVersionInfo = (aiProvider: CatalogAIProvider, info?: AIProviderVersionInfo) => {
    if (!aiProvider.installed) return null;
    if (!info) {
      return versionChecking ? (
        <div className="ai-provider-version-panel checking">
          <span className="ai-provider-check-spinner" aria-hidden="true" />
          <span>{t('settings.aiProviders.version.checking')}</span>
        </div>
      ) : null;
    }
    const allCompared = info.components.length > 0
      && info.components.every((component) => component.current_version && component.latest_version && !component.error);
    const status = info.update_available ? 'update' : allCompared ? 'current' : 'local';
    return (
      <div className={`ai-provider-version-panel ${status}`}>
        <div className="ai-provider-version-panel-head">
          <strong>{t(`settings.aiProviders.version.status.${status}`)}</strong>
          {versionsCheckedAt && (
            <span>{t('settings.aiProviders.version.checkedAt', { value: new Date(versionsCheckedAt).toLocaleString() })}</span>
          )}
        </div>
        <div className="ai-provider-version-components">
          {info.components.map((component) => (
            <div key={`${component.kind}-${component.name}`} className="ai-provider-version-component">
              <div className="ai-provider-version-component-main">
                <code>{component.name}</code>
                <span className="ai-provider-version-kind">{component.kind}</span>
                <span>
                  {component.current_version || t('settings.aiProviders.version.unknown')}
                  {component.update_available && component.latest_version
                    ? ` → ${component.latest_version}`
                    : ''}
                </span>
                {component.update_available && (
                  <span className="ai-provider-version-update-badge">{t('settings.aiProviders.version.updateAvailable')}</span>
                )}
              </div>
            </div>
          ))}
        </div>
        {info.executable_path && (
          <div className="ai-provider-install-row">
            <span className="ai-provider-install-label">{t('settings.aiProviders.directory.executablePath')}</span>
            <code>{info.executable_path}</code>
          </div>
        )}
        {info.upgrade_instructions && <pre className="ai-provider-install-output">{info.upgrade_instructions}</pre>}
        {!!info.upgrade_commands?.length && (
          <div className="ai-provider-install-row">
            <span className="ai-provider-install-label">{t('settings.aiProviders.directory.upgradeCommands')}</span>
            <div className="ai-provider-install-commands">
              {info.upgrade_commands.map((command) => <code key={command}>{command}</code>)}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderCard = (aiProvider: CatalogAIProvider) => {
    const command = [aiProvider.definition.acp_program, ...(aiProvider.definition.acp_args || [])]
      .filter(Boolean)
      .join(' ');
    const busy = installBusy?.id === aiProvider.ai_provider_id;
    const requestError = requestErrors[aiProvider.ai_provider_id];
    const checkFeedback = validationFeedback[aiProvider.ai_provider_id];
    const versionInfo = versions[aiProvider.ai_provider_id];
    const installedVersion = versionInfo?.components.find((component) => component.name === aiProvider.definition.bin && component.current_version)
      ?? versionInfo?.components.find((component) => component.current_version);
    const diagnostics = [aiProvider.availability_error, aiProvider.delete_error,
      ...(versionInfo?.components.flatMap((component) => component.error ? [`${component.name}\n${component.error}`] : []) ?? [])]
      .filter(Boolean);
    const expanded = expandedAIProviderId === aiProvider.ai_provider_id;
    const detailId = `ai-provider-install-details-${aiProvider.ai_provider_id}`;
    const showManual = aiProvider.source === 'builtin' && !aiProvider.deprecated
      && !aiProvider.installed && !aiProvider.auto_installable;
    return (
      <div key={aiProvider.ai_provider_id} className="ai-provider-install-card" data-testid="ai-provider-install-card" data-ai-provider-id={aiProvider.ai_provider_id}>
        <div className="ai-provider-install-card-head">
          <div className="ai-provider-install-card-summary">
            {renderIcon(aiProvider.icon_url)}
            <span className="ai-provider-install-card-heading">
              <span className="ai-provider-install-card-title">
                <span className="ai-provider-install-name">{aiProvider.display_name}</span>
                {aiProvider.source === 'builtin' && aiProvider.install_method && (
                  <span className={`ai-provider-install-method method-${aiProvider.install_method}`}>
                    {t(`settings.aiProviders.method.${aiProvider.install_method}`)}
                  </span>
                )}
                {aiProvider.source === 'custom' && (
                  <span className="ai-provider-install-method method-custom">{t('settings.aiProviders.source.custom')}</span>
                )}
              </span>
              <span className="ai-provider-install-meta">
                <span className={`ai-provider-status ai-provider-status-${aiProvider.availability}`}>
                  {t(`settings.aiProviders.status.${aiProvider.availability}`)}
                </span>
                {aiProvider.refreshing && <span className="ai-provider-auto-check-status" role="status"><span className="ai-provider-check-spinner" aria-hidden="true" />{t('settings.aiProviders.checkingAvailability')}</span>}
                {installedVersion && <code className="ai-provider-install-rev" title={installedVersion.name}>{installedVersion.current_version}</code>}
                {versionInfo?.update_available && (
                  <span className="ai-provider-version-update-badge">
                    {t(versionInfo.upgrade_supported ? 'settings.aiProviders.version.updateAvailable' : 'settings.aiProviders.directory.manualUpdate')}
                  </span>
                )}
              </span>
            </span>
          </div>
          <div className="ai-provider-install-card-actions">
            {aiProvider.installed && !aiProvider.deprecated && aiProvider.lifecycle === 'active' && (
              <button type="button" className="settings-btn settings-btn-secondary ai-provider-auth-btn"
                disabled={operationPending}
                onClick={() => setAuthenticationAIProvider(aiProvider)} data-testid="ai-provider-auth-button">
                {t(aiProvider.availability === 'needs_authentication' ? 'settings.aiProviders.auth.login' : 'settings.aiProviders.auth.manage')}
              </button>
            )}
            {aiProvider.source === 'builtin' && !aiProvider.deprecated && !aiProvider.installed && aiProvider.auto_installable && (
              <button
                type="button"
                className="ai-provider-install-btn"
                disabled={operationPending}
                onClick={() => void runAction(aiProvider, 'install')}
                data-testid="ai-provider-install-button"
              >
                {busy && installBusy?.action === 'install'
                  ? t('settings.aiProviders.installing')
                  : t('settings.aiProviders.install')}
              </button>
            )}
            {canUpgrade(aiProvider) && (
              <button
                type="button"
                className="settings-btn ai-provider-upgrade-btn"
                disabled={operationPending || versionChecking}
                onClick={() => void runAction(aiProvider, 'upgrade')}
                data-testid="ai-provider-upgrade-button"
              >
                {busy && installBusy?.action === 'upgrade'
                  ? t('settings.aiProviders.version.upgrading')
                  : t('settings.aiProviders.version.upgrade')}
              </button>
            )}
            {aiProvider.source === 'builtin' && !aiProvider.deprecated && aiProvider.installed && aiProvider.auto_uninstallable && (
              <button
                type="button"
                className="settings-btn ai-provider-uninstall-btn"
                disabled={operationPending}
                onClick={() => void runAction(aiProvider, 'uninstall')}
                data-testid="ai-provider-uninstall-button"
              >
                {busy && installBusy?.action === 'uninstall' ? t('settings.aiProviders.uninstalling') : t('settings.aiProviders.uninstall')}
              </button>
            )}
          </div>
          <button
            type="button"
            className="ai-provider-install-card-toggle"
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-label={t(expanded ? 'settings.aiProviders.collapseDetails' : 'settings.aiProviders.expandDetails', {
              name: aiProvider.display_name || aiProvider.ai_provider_id,
            })}
            onClick={() => toggleAIProviderDetails(aiProvider.ai_provider_id)}
            data-testid="ai-provider-install-card-toggle"
          >
            <span className="ai-provider-install-toggle-label">
              {t(expanded ? 'settings.aiProviders.collapse' : 'settings.aiProviders.expand')}
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d={expanded ? 'M5 12.5 10 7.5l5 5' : 'm5 7.5 5 5 5-5'} />
              </svg>
            </span>
          </button>
        </div>

        {diagnostics.length > 0 && <details className="ai-provider-directory-diagnostics">
          <summary>{t('settings.aiProviders.viewDiagnostics')}</summary>
          <pre className="ai-provider-directory-error">{diagnostics.join('\n\n')}</pre>
        </details>}

        {checkFeedback && (
          <div
            id={`ai-provider-check-feedback-${aiProvider.ai_provider_id}`}
            className={`ai-provider-check-feedback ${checkFeedback.status}`}
            role="status"
            aria-live="polite"
          >
            <span className="ai-provider-check-feedback-icon" aria-hidden="true">
              !
            </span>
            <div className="ai-provider-check-feedback-content">
              <strong>
                {t(`settings.aiProviders.checkStatus.${checkFeedback.status}`)}
              </strong>
              <pre>{checkFeedback.message}</pre>
            </div>
          </div>
        )}

        {busy && installBusy && (
          <div className={`ai-provider-install-progress ${installBusy.action}`} role="status" aria-live="polite">
            <span className="ai-provider-check-spinner" aria-hidden="true" />
            <div>
              <strong>{t(`settings.aiProviders.request.progress.${installBusy.action}`)}</strong>
              <span>{t('settings.aiProviders.request.progressHint')}</span>
            </div>
          </div>
        )}

        {expanded && (
          <div
            id={detailId}
            className="ai-provider-install-card-body"
            role="region"
            aria-label={t('settings.aiProviders.detailsFor', { name: aiProvider.display_name || aiProvider.ai_provider_id })}
            data-testid="ai-provider-install-card-details"
          >
            <div className="ai-provider-install-actions">
              {installedIds.has(aiProvider.ai_provider_id) && (
                <button type="button" className="settings-btn settings-btn-secondary"
                  disabled={operationPending} onClick={() => void revalidate(aiProvider)}>
                  {t('settings.aiProviders.checkAvailability')}
                </button>
              )}
              {aiProvider.ai_provider_id === 'codex' && onOpenCodexAccounts && (
                <button type="button" className="settings-btn settings-btn-secondary"
                  disabled={!!installBusy || !!managementPending} onClick={onOpenCodexAccounts}>
                  {t('settings.codexAccounts.title')}
                </button>
              )}
              {aiProvider.source === 'custom' && aiProvider.lifecycle === 'active' && (
                <>
                  <button className="settings-btn settings-btn-secondary" disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null} onClick={() => openCustomForm(aiProvider)}>
                    {t('common.edit')}
                  </button>
                  <button className="settings-btn settings-btn-danger" disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null} onClick={() => void deleteCustom(aiProvider)}>
                    {t('common.delete')}
                  </button>
                  <button className="settings-btn settings-btn-danger" disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null} onClick={() => void deleteCustom(aiProvider, true)}>
                    {t('settings.aiProviders.forceDelete')}
                  </button>
                </>
              )}
              {aiProvider.source === 'custom' && aiProvider.lifecycle === 'deleting' && (
                <button className="settings-btn settings-btn-danger" disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null} onClick={() => void deleteCustom(aiProvider, true)}>
                  {t('common.retry')}
                </button>
              )}
              {aiProvider.source === 'custom' && aiProvider.lifecycle === 'deleted' && (
                <button className="settings-btn settings-btn-secondary" disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null} onClick={() => openCustomForm(aiProvider, true)}>
                  {t('common.restore')}
                </button>
              )}
            </div>

            {renderVersionInfo(aiProvider, versionInfo)}
            <div className="ai-provider-install-row">
              <span className="ai-provider-install-label">AIProvider ID</span>
              <code>{aiProvider.ai_provider_id}</code>
              {aiProvider.current_revision && <code title={t('settings.aiProviders.revisions')}>{aiProvider.current_revision}</code>}
            </div>
            <div className="ai-provider-install-row">
              <span className="ai-provider-install-label">{t('settings.aiProviders.launchDefinition')}</span>
              <code>{command}</code>
            </div>
            {aiProvider.install_commands && aiProvider.install_commands.length > 0 && (
              <div className="ai-provider-install-row">
                <span className="ai-provider-install-label">{t('settings.aiProviders.installCommands')}</span>
                <div className="ai-provider-install-commands">
                  {aiProvider.install_commands.map((cmd) => <code key={cmd}>{cmd}</code>)}
                </div>
              </div>
            )}
            {aiProvider.uninstall_commands && aiProvider.uninstall_commands.length > 0 && (
              <div className="ai-provider-install-row">
                <span className="ai-provider-install-label">{t('settings.aiProviders.uninstallCommands')}</span>
                <div className="ai-provider-install-commands">
                  {aiProvider.uninstall_commands.map((cmd) => <code key={cmd}>{cmd}</code>)}
                </div>
              </div>
            )}
            {showManual && (
              <div className="ai-provider-install-instructions">
                {aiProvider.install_instructions || t('settings.aiProviders.directory.manualInstall')}
              </div>
            )}
            {aiProvider.installed && aiProvider.last_validation_status && aiProvider.last_validation_at ? (
              <div className="ai-provider-install-meta">
                <span>
                  {t('settings.aiProviders.lastValidation')}: {t(`settings.aiProviders.status.${aiProvider.last_validation_status}`)}
                </span>
                <span>{new Date(aiProvider.last_validation_at).toLocaleString()}</span>
              </div>
            ) : null}
            <details className="ai-provider-directory-revisions" onToggle={(event) => {
              if (event.currentTarget.open) void loadRevisions(aiProvider.ai_provider_id);
            }}>
              <summary>{t('settings.aiProviders.revisions')}</summary>
              {(revisionMap[aiProvider.ai_provider_id] || []).map((revision) => (
                <div key={revision.revision} className="ai-provider-directory-revision">
                  <code>{revision.revision}</code>
                  <span>{revision.definition.acp_program}</span>
                  {revision.definition.acp_args.map((arg, index) => (
                    <code key={`${revision.revision}-${index}`}>{arg}</code>
                  ))}
                </div>
              ))}
            </details>
          </div>
        )}

        {requestError && (
          <div
            className={`ai-provider-install-request-feedback ${requestError.kind} ${requestError.action}`}
            role="alert"
            data-testid="ai-provider-install-request-feedback"
          >
            <span className="ai-provider-install-request-icon" aria-hidden="true">
              {requestError.kind === 'busy' ? '…' : '×'}
            </span>
            <div className="ai-provider-install-request-content">
              <strong>
                {t(`settings.aiProviders.request.${requestError.kind}Title`, {
                  action: t(`settings.aiProviders.request.action.${requestError.action}`),
                })}
              </strong>
              <p>{t(`settings.aiProviders.request.${requestError.kind}Hint`, {
                action: t(`settings.aiProviders.request.action.${requestError.action}`),
              })}</p>
              <pre>{requestError.detail}</pre>
            </div>
            <div className="ai-provider-install-request-actions">
              <button
                type="button"
                className="settings-btn settings-btn-secondary"
                onClick={() => dismissRequestError(aiProvider.ai_provider_id)}
              >
                {t('common.close')}
              </button>
              <button
                type="button"
                className={'settings-btn ai-provider-' + requestError.action + '-retry-btn'}
                disabled={operationPending || (requestError.action === 'upgrade' && (versionChecking || !canUpgrade(aiProvider)))}
                onClick={() => void runAction(aiProvider, requestError.action, true)}
              >
                {t('settings.aiProviders.request.retry')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  };

  if (loading) {
    return <div className="ai-provider-install-loading">{t('common.loading')}</div>;
  }
  if (loadError && !hasLoadedCatalog) {
    return (
      <div className="ai-provider-install-load-error">
        <span>{t('common.loadFailed')}: {loadError}</span>
        <button className="ai-provider-install-retry" onClick={() => void loadData()}>{t('common.retry')}</button>
      </div>
    );
  }

  return (
    <div className="ai-provider-install">
      <div className="ai-provider-directory-toolbar">
        <div className="ai-provider-directory-toolbar-title">
          <strong>{t('settings.aiProviders.installedCount', { count: installedProviders.length })}</strong>
          {batchUpgradeCandidates.length > 0 && (
            <span className="ai-provider-version-count">
              {t('settings.aiProviders.version.aiProviderUpdateCount', {
                count: batchUpgradeCandidates.length,
              })}
            </span>
          )}
        </div>
        <div className="ai-provider-directory-toolbar-actions">
          <button
            className="settings-btn ai-provider-upgrade-all-btn"
            disabled={batchUpgradeCandidates.length === 0 || versionChecking || operationPending}
            onClick={() => void upgradeAll()}
            data-testid="ai-provider-upgrade-all-button"
          >
            {batchUpgrade && <span className="ai-provider-check-spinner" aria-hidden="true" />}
            {t('settings.aiProviders.version.upgradeAll')}
          </button>
          <button
            className="settings-btn settings-btn-secondary ai-provider-version-check-btn"
            disabled={versionChecking || operationPending}
            onClick={() => void refreshDirectory()}
          >
            {versionChecking && <span className="ai-provider-check-spinner" aria-hidden="true" />}
            {t(versionChecking ? 'settings.aiProviders.version.checking' : 'settings.aiProviders.version.check')}
          </button>
          <button
            className="settings-btn settings-btn-secondary ai-provider-add-btn"
            disabled={operationPending}
            onClick={() => openCustomForm()}
            data-testid="ai-provider-add-button"
          >
            {t('settings.aiProviders.addCustom')}
          </button>
        </div>
      </div>

      {batchUpgrade && (
        <div className="ai-provider-batch-upgrade-progress" role="status" aria-live="polite" data-testid="ai-provider-batch-upgrade-progress">
          <span className="ai-provider-check-spinner" aria-hidden="true" />
          <div>
            <strong>{t('settings.aiProviders.version.batchProgress', {
              completed: batchUpgrade.completed,
              total: batchUpgrade.total,
            })}</strong>
            <span>{t('settings.aiProviders.version.batchCurrent', { name: batchUpgrade.currentAIProviderName })}</span>
            <code>{batchUpgrade.currentAIProviderId}</code>
          </div>
        </div>
      )}

      {catalogRefreshError && (
        <pre className="ai-provider-install-request-error" role="alert">{catalogRefreshError}</pre>
      )}
      {loadError && hasLoadedCatalog && (
        <pre className="ai-provider-install-request-error" role="alert">{loadError}</pre>
      )}

      {Object.entries(results).map(([aiProviderId, entry]) => renderResult(aiProviderId, entry.action, entry.result))}

      {versionError && (
        <pre className="ai-provider-install-request-error">{versionError}</pre>
      )}

      {managementMessage && (
        <pre className="ai-provider-install-request-error">{managementMessage}</pre>
      )}
      {authenticationAIProvider && <AIProviderAuthenticationPanel
        key={authenticationAIProvider.ai_provider_id}
        aiProviderId={authenticationAIProvider.ai_provider_id}
        name={authenticationAIProvider.display_name}
        request={authRequest}
        onClose={() => setAuthenticationAIProvider(null)}
        onChanged={() => {
          setValidationFeedback((current) => {
            const next = { ...current };
            delete next[authenticationAIProvider.ai_provider_id];
            return next;
          });
          window.dispatchEvent(new CustomEvent('quartet:ai-provider-catalog-changed', { detail: { aiProviderId: authenticationAIProvider.ai_provider_id } }));
          void loadData(false);
        }}
      />}
      {deleteResult && (
        <details className="ai-provider-install-result-details" open>
          <summary>{t('settings.aiProviders.deleteResult')}</summary>
          <pre className="ai-provider-install-output">
            {t('settings.aiProviders.deleteImpact.cleared', {
              value: deleteResult.impact.cleared_settings.join(', ') || t('common.none'),
            })}
            {'\n'}
            {t('settings.aiProviders.deleteImpact.workflows', {
              value: deleteResult.impact.retained_workflows.join(', ') || t('common.none'),
            })}
            {'\n'}
            {t('settings.aiProviders.deleteImpact.schedules', {
              value: deleteResult.impact.retained_schedules.join(', ') || t('common.none'),
            })}
            {'\n'}
            {t('settings.aiProviders.deleteImpact.jobs', {
              value: deleteResult.impact.retained_jobs.join(', ') || t('common.none'),
            })}
            {'\n'}
            {t('settings.aiProviders.deleteImpact.sessions', {
              value: deleteResult.impact.retained_sessions.join(', ') || t('common.none'),
            })}
          </pre>
          {(deleteResult.stop_results || []).map((result) => (
            <pre key={result.job_id} className={`ai-provider-install-output ${result.error ? 'error' : ''}`}>
              {result.job_id}: {result.stopped ? t('settings.aiProviders.stopSucceeded') : result.error}
            </pre>
          ))}
        </details>
      )}

      {catalog.length === 0 && Object.keys(results).length === 0 && (
        <div className="ai-provider-install-empty">{t('settings.aiProviders.empty')}</div>
      )}

      {catalog.length > 0 && (
        <input
          className="settings-input ai-provider-search"
          type="search"
          placeholder={t('settings.aiProviders.directory.search')}
          aria-label={t('settings.aiProviders.directory.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      )}

      <div className="ai-provider-install-list">
        {discoveredProviders.map(renderCard)}
        {query && discoveredProviders.length === 0 && (
          <div className="ai-provider-install-empty" role="status">{t('settings.aiProviders.directory.noMatches')}</div>
        )}
        {!query && otherProviders.length > 0 && (
          <>
            <button
              className="settings-btn settings-btn-secondary ai-provider-more-toggle"
              aria-controls="ai-provider-more-list"
              aria-expanded={moreProvidersExpanded}
              onClick={() => {
                if (moreProvidersExpanded && expandedAIProviderId && !installedIds.has(expandedAIProviderId)) {
                  setExpandedAIProviderId('');
                }
                setShowMoreProviders(!moreProvidersExpanded);
              }}
              type="button"
            >
              {t('settings.aiProviders.directory.more')}
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d={moreProvidersExpanded ? 'M5 12.5 10 7.5l5 5' : 'm5 7.5 5 5 5-5'} />
              </svg>
            </button>
            <div id="ai-provider-more-list" className="ai-provider-install-list">
              {otherProviders.filter((item) =>
                moreProvidersExpanded || installBusy?.id === item.ai_provider_id || !!requestErrors[item.ai_provider_id],
              ).map(renderCard)}
            </div>
          </>
        )}
      </div>

      {form && (
        <div className="ai-provider-custom-form-overlay" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setForm(null);
        }}>
          <div className="ai-provider-custom-form-modal">
            <div className="ai-provider-custom-form-modal-header">
              <strong>{form.aiProviderId ? (form.restore ? t('common.restore') : t('common.edit')) : t('common.add')}</strong>
              <button className="ai-provider-install-result-dismiss" onClick={() => setForm(null)}>×</button>
            </div>
            <div className="ai-provider-custom-form">
              <div className="settings-form-group">
                <label className="settings-label">{t('settings.aiProviders.form.displayName')}</label>
                <input className="settings-input" value={form.displayName} onChange={(event) => setForm({ ...form, displayName: event.target.value })} />
              </div>
              <div className="settings-form-group">
                <label className="settings-label">{t('settings.aiProviders.form.iconUrl')}</label>
                <input className="settings-input" value={form.iconUrl} onChange={(event) => setForm({ ...form, iconUrl: event.target.value })} />
              </div>
              <div className="settings-form-group">
                <label className="settings-label">{t('settings.aiProviders.form.bin')}</label>
                <input className="settings-input" value={form.bin} onChange={(event) => setForm({ ...form, bin: event.target.value })} />
              </div>
              <div className="settings-form-group">
                <label className="settings-label">{t('settings.aiProviders.form.acpProgram')}</label>
                <input className="settings-input" value={form.acpProgram} onChange={(event) => setForm({ ...form, acpProgram: event.target.value })} />
              </div>
              <div className="settings-form-group">
                <label className="settings-label">{t('settings.aiProviders.form.arguments')}</label>
                <textarea className="settings-input" rows={4} value={form.argsText} onChange={(event) => setForm({ ...form, argsText: event.target.value })} />
              </div>
              {(!form.aiProviderId || form.restore) && (
                <div className="settings-form-group">
                  <label className="settings-label">{t('settings.aiProviders.form.environment')}</label>
                  <textarea className="settings-input" rows={4} value={form.environmentText} onChange={(event) => setForm({ ...form, environmentText: event.target.value })} placeholder="KEY=value" />
                </div>
              )}
              <label className="ai-provider-custom-checkbox">
                <input type="checkbox" checked={form.supportsHeadlessPrint} onChange={(event) => setForm({ ...form, supportsHeadlessPrint: event.target.checked })} />
                <span>bin -p prompt</span>
              </label>
              <div className="settings-btn-group">
                <button className="settings-btn settings-btn-secondary" onClick={() => setForm(null)}>{t('common.cancel')}</button>
                <button
                  className="settings-btn settings-btn-primary"
                  disabled={managementPending !== '' || batchUpgrade !== null || installBusy !== null}
                  onClick={() => void submitCustom()}
                  data-testid="ai-provider-custom-save-button"
                >
                  {t('common.save')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
