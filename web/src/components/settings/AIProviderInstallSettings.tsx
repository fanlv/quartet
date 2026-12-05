import { useCallback, useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { isImageUrl, resolveIconSrc } from '../../utils/url';
import { clearDeletedAIProviderLocalPreferences } from '../../utils/workspace';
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
  status: 'warning';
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

type UpgradeRequestOutcome = 'result' | 'error' | 'conflict';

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
    && typeof value.upgrade_supported === 'boolean';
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

function readUpgradeResult(
  t: TFunction,
  data: Record<string, unknown>,
  expectedAIProviderId: string,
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
      || ('error' in result.validation && typeof result.validation.error !== 'string')
  )) {
    issue = { key: 'settings.aiProviders.diagnostics.shape.upgradeValidationShape' };
  }
  if (issue) {
    throw invalidResponseShape(t, context, raw, issue);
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
  const [expandedAIProviderIds, setExpandedAIProviderIds] = useState<Set<string>>(() => new Set());
  const batchUpgradeRunningRef = useRef(false);
  const installActionRunningRef = useRef(false);
  const autoValidatedRef = useRef(new Set<string>());
  const validationTargets = JSON.stringify(catalog
    .filter((aiProvider) => aiProvider.installed && !aiProvider.deprecated && aiProvider.lifecycle === 'active')
    .map((aiProvider) => ({ aiProviderId: aiProvider.ai_provider_id, revision: aiProvider.current_revision || '' })));

  useEffect(() => {
    const targets = JSON.parse(validationTargets) as Array<{ aiProviderId: string; revision: string }>;
    const validated = autoValidatedRef.current;
    const currentKeys = new Set(targets.map(({ aiProviderId, revision }) => JSON.stringify([aiProviderId, revision])));
    for (const key of validated) {
      if (!currentKeys.has(key)) validated.delete(key);
    }
    if (targets.length === 0) return;
    const controller = new AbortController();
    const inFlight = new Set<string>();
    const updateAIProvider = (aiProviderId: string, revision: string, update: Partial<CatalogAIProvider>) => {
      if (controller.signal.aborted) return;
      setCatalog((current) => current.map((aiProvider) => aiProvider.ai_provider_id === aiProviderId
        && (aiProvider.current_revision || '') === revision && aiProvider.installed && aiProvider.lifecycle === 'active'
        ? { ...aiProvider, ...update } : aiProvider));
    };
    const checkNext = async () => {
      while (!controller.signal.aborted) {
        const target = targets.shift();
        if (!target) return;
        const { aiProviderId, revision } = target;
        const key = JSON.stringify([aiProviderId, revision]);
        if (validated.has(key)) continue;
        validated.add(key);
        inFlight.add(key);
        updateAIProvider(aiProviderId, revision, { refreshing: true });
        try {
          const data = await authRequest(`/api/v1/ai-provider/${encodeURIComponent(aiProviderId)}/revalidate`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ revision }),
          });
          if (controller.signal.aborted) return;
          const validation = data.validation as { success?: boolean; error?: string; authentication_required?: boolean; refreshed_at?: number } | undefined;
          if (!validation || typeof validation.success !== 'boolean'
            || (validation.error !== undefined && typeof validation.error !== 'string')
            || (validation.authentication_required !== undefined && typeof validation.authentication_required !== 'boolean')) {
            throw new Error(JSON.stringify(data, null, 2));
          }
          const status = validation.success ? 'available' : validation.authentication_required ? 'needs_authentication' : 'unavailable';
          const detail = !validation.success ? validation.error || JSON.stringify(data, null, 2) : undefined;
          updateAIProvider(aiProviderId, revision, {
            availability: status, availability_error: detail, refreshing: false,
            last_validation_status: status, last_validation_error: detail,
            last_validation_at: typeof validation.refreshed_at === 'number' ? validation.refreshed_at : Date.now(),
          });
          const warning = typeof data.warning === 'string' ? data.warning : '';
          if (warning) {
            setValidationFeedback((current) => ({ ...current, [aiProviderId]: { status: 'warning', message: warning } }));
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          updateAIProvider(aiProviderId, revision, {
            availability: 'unavailable', refreshing: false,
            availability_error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          inFlight.delete(key);
        }
      }
    };
    void Promise.all([checkNext(), checkNext()]);
    return () => {
      controller.abort();
      for (const key of inFlight) validated.delete(key);
    };
  }, [validationTargets, authRequest]);

  const loadData = useCallback(async (showLoading = true, preserveContentOnError = false) => {
    if (showLoading) setLoading(true);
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
      setCatalog(prioritizeCatalogAIProviders([...catalogData, ...deletedData]));
      setHasLoadedCatalog(true);
      setCatalogRefreshError('');
    } catch (err) {
      if (preserveContentOnError) {
        setCatalogRefreshError(err instanceof Error ? err.message : String(err));
      } else {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [t]);

  const loadVersions = useCallback(async (force = false) => {
    setVersionChecking(true);
    setVersionError('');
    try {
      const query = force ? '?force=1' : '';
      const url = `/api/v1/ai-provider/versions${query}`;
      const data = await requestJSON(t, url, undefined, (response, context, raw) => (
        readVersionResponse(t, response, context, raw)
      ));
      setVersions(Object.fromEntries(data.aiProviders.map((item) => [item.ai_provider_id, item])));
      setVersionsCheckedAt(data.checkedAt);
    } catch (err) {
      setVersions({});
      setVersionsCheckedAt(null);
      setVersionError(err instanceof Error ? err.message : String(err));
    } finally {
      setVersionChecking(false);
    }
  }, [t]);

  useEffect(() => {
    void loadData();
    void loadVersions();
  }, [loadData, loadVersions]);

  const batchUpgradeCandidates = catalog.filter((aiProvider) => {
    const version = versions[aiProvider.ai_provider_id];
    return aiProvider.source === 'builtin'
      && !aiProvider.deprecated
      && aiProvider.installed
      && version?.update_available === true
      && version.upgrade_supported === true;
  });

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

  const install = async (aiProviderId: string) => {
    if (installActionRunningRef.current || batchUpgradeRunningRef.current || managementPending !== '' || form !== null) return;
    installActionRunningRef.current = true;
    setInstallBusy({ id: aiProviderId, action: 'install' });
    setRequestErrors((prev) => ({ ...prev, [aiProviderId]: undefined }));
    setResults((prev) => {
      const next = { ...prev };
      delete next[aiProviderId];
      return next;
    });
    try {
      const url = '/api/v1/ai-provider/install';
      const data = await requestJSON(t, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ai_provider_id: aiProviderId }),
      });
      const result = data.result as InstallResult;
      setResults((prev) => ({ ...prev, [aiProviderId]: { action: 'install', result } }));
      await loadData();
      await loadVersions(true);
    } catch (err) {
      setRequestErrors((prev) => ({ ...prev, [aiProviderId]: toInstallRequestFailure(err, 'install') }));
    } finally {
      setInstallBusy(null);
      installActionRunningRef.current = false;
    }
  };

  const upgradeChanges = (aiProvider: CatalogAIProvider) => {
    const version = versions[aiProvider.ai_provider_id];
    return (version?.components || [])
      .filter((component) => component.update_available)
      .map((component) => `${component.name}: ${component.current_version || t('settings.aiProviders.version.notInstalled')} → ${component.latest_version || '?'}`)
      .join('\n');
  };

  const runUpgradeRequest = async (aiProviderId: string): Promise<UpgradeRequestOutcome> => {
    setRequestErrors((prev) => ({ ...prev, [aiProviderId]: undefined }));
    setResults((prev) => {
      const next = { ...prev };
      delete next[aiProviderId];
      return next;
    });
    try {
      const url = `/api/v1/ai-provider/${encodeURIComponent(aiProviderId)}/upgrade`;
      const result = await requestJSON(t, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }, (data, context, raw) => readUpgradeResult(t, data, aiProviderId, context, raw));
      setResults((prev) => ({ ...prev, [aiProviderId]: { action: 'upgrade', result } }));
      return 'result';
    } catch (err) {
      setRequestErrors((prev) => ({ ...prev, [aiProviderId]: toInstallRequestFailure(err, 'upgrade') }));
      return err instanceof ResponseError && err.status === 409 ? 'conflict' : 'error';
    }
  };

  const upgrade = async (aiProvider: CatalogAIProvider, skipConfirm = false) => {
    if (installActionRunningRef.current || batchUpgradeRunningRef.current || managementPending !== '' || form !== null) return;
    const version = versions[aiProvider.ai_provider_id];
    if (!version?.update_available || !version.upgrade_supported) return;
    const changes = upgradeChanges(aiProvider);
    if (!skipConfirm && !window.confirm(t('settings.aiProviders.version.upgradeConfirm', {
      name: aiProvider.display_name,
      changes,
    }))) return;

    installActionRunningRef.current = true;
    setInstallBusy({ id: aiProvider.ai_provider_id, action: 'upgrade' });
    try {
      await runUpgradeRequest(aiProvider.ai_provider_id);
    } finally {
      try {
        await Promise.all([
          loadData(false, true),
          loadVersions(true),
        ]);
      } finally {
        setInstallBusy(null);
        installActionRunningRef.current = false;
      }
    }
  };

  const upgradeAll = async () => {
    const candidates = [...batchUpgradeCandidates];
    if (batchUpgradeRunningRef.current || installActionRunningRef.current || candidates.length === 0 || installBusy !== null || managementPending !== '' || versionChecking || form !== null) return;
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
        const outcome = await runUpgradeRequest(aiProvider.ai_provider_id);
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
        await loadData(false, true);
        await loadVersions(true);
      } finally {
        setInstallBusy(null);
        setBatchUpgrade(null);
        batchUpgradeRunningRef.current = false;
      }
    }
  };

  const uninstall = async (aiProvider: CatalogAIProvider) => {
    if (installActionRunningRef.current || batchUpgradeRunningRef.current || managementPending !== '' || form !== null) return;
    const commands = (aiProvider.uninstall_commands || []).join('\n');
    if (!window.confirm(t('settings.aiProviders.uninstallConfirm', {
      name: aiProvider.display_name,
      commands,
    }))) return;
    installActionRunningRef.current = true;
    setInstallBusy({ id: aiProvider.ai_provider_id, action: 'uninstall' });
    setRequestErrors((prev) => ({ ...prev, [aiProvider.ai_provider_id]: undefined }));
    setResults((prev) => {
      const next = { ...prev };
      delete next[aiProvider.ai_provider_id];
      return next;
    });
    try {
      const url = `/api/v1/ai-provider/${encodeURIComponent(aiProvider.ai_provider_id)}/uninstall`;
      const data = await requestJSON(t, url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const result = data.result as InstallResult;
      setResults((prev) => ({ ...prev, [aiProvider.ai_provider_id]: { action: 'uninstall', result } }));
      await loadData();
      await loadVersions(true);
    } catch (err) {
      setRequestErrors((prev) => ({ ...prev, [aiProvider.ai_provider_id]: toInstallRequestFailure(err, 'uninstall') }));
    } finally {
      setInstallBusy(null);
      installActionRunningRef.current = false;
    }
  };

  const retryInstallAction = (aiProvider: CatalogAIProvider, action: InstallAction) => {
    if (action === 'upgrade') {
      void upgrade(aiProvider, true);
      return;
    }
    if (action === 'uninstall') {
      void uninstall(aiProvider);
      return;
    }
    void install(aiProvider.ai_provider_id);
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

  const toggleAIProviderDetails = (aiProviderId: string) => {
    setExpandedAIProviderIds((current) => {
      const next = new Set(current);
      if (next.has(aiProviderId)) {
        next.delete(aiProviderId);
      } else {
        next.add(aiProviderId);
      }
      return next;
    });
  };

  const renderIcon = (icon: string) =>
    isImageUrl(icon) ? (
      <img src={resolveIconSrc(icon)} alt="" className="ai-provider-install-icon" referrerPolicy="no-referrer" />
    ) : (
      <span className="ai-provider-install-icon ai-provider-install-icon-emoji">{icon}</span>
    );

  const renderResult = (aiProviderId: string, action: InstallAction, result: InstallResult) => {
    const aiProviderName = catalog.find((aiProvider) => aiProvider.ai_provider_id === aiProviderId)?.display_name || aiProviderId;
    const stepsSucceeded = result.steps.every((step) => step.exit_code === 0 && !step.error && !step.timed_out);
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
          : result.installed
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
    const hasKnownLatest = info.components.some((component) => !!component.latest_version);
    const status = info.update_available ? 'update' : hasKnownLatest ? 'current' : 'local';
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
                  {component.current_version || t('settings.aiProviders.version.notInstalled')}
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
          <strong>{t('settings.aiProviders.installedCount', { count: catalog.filter((aiProvider) => aiProvider.installed).length })}</strong>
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
            disabled={batchUpgradeCandidates.length === 0 || versionChecking || installBusy !== null || managementPending !== '' || form !== null}
            onClick={() => void upgradeAll()}
            data-testid="ai-provider-upgrade-all-button"
          >
            {batchUpgrade && <span className="ai-provider-check-spinner" aria-hidden="true" />}
            {t('settings.aiProviders.version.upgradeAll')}
          </button>
          <button
            className="settings-btn settings-btn-secondary ai-provider-version-check-btn"
            disabled={versionChecking || installBusy !== null || managementPending !== ''}
            onClick={() => void loadVersions(true)}
          >
            {versionChecking && <span className="ai-provider-check-spinner" aria-hidden="true" />}
            {t(versionChecking ? 'settings.aiProviders.version.checking' : 'settings.aiProviders.version.check')}
          </button>
          <button
            className="settings-btn settings-btn-secondary ai-provider-add-btn"
            disabled={batchUpgrade !== null || installBusy !== null || managementPending !== ''}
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

      <div className="ai-provider-install-list">
        {catalog.map((aiProvider) => {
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
          const expanded = expandedAIProviderIds.has(aiProvider.ai_provider_id);
          const detailId = `ai-provider-install-details-${aiProvider.ai_provider_id}`;
          const showManual = aiProvider.source === 'builtin' && !aiProvider.deprecated
            && !aiProvider.installed && !aiProvider.auto_installable && !!aiProvider.install_instructions;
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
                        <span className="ai-provider-version-update-badge">{t('settings.aiProviders.version.updateAvailable')}</span>
                      )}
                    </span>
                  </span>
                </div>
                <div className="ai-provider-install-card-actions">
                  {aiProvider.installed && !aiProvider.deprecated && aiProvider.lifecycle === 'active' && (
                    <button type="button" className="settings-btn settings-btn-secondary ai-provider-auth-btn"
                      disabled={installBusy !== null || managementPending !== '' || form !== null}
                      onClick={() => setAuthenticationAIProvider(aiProvider)} data-testid="ai-provider-auth-button">
                      {t(aiProvider.availability === 'needs_authentication' ? 'settings.aiProviders.auth.login' : 'settings.aiProviders.auth.manage')}
                    </button>
                  )}
                  {aiProvider.source === 'builtin' && !aiProvider.deprecated && !aiProvider.installed && aiProvider.auto_installable && (
                    <button
                      type="button"
                      className="ai-provider-install-btn"
                      disabled={installBusy !== null || managementPending !== '' || form !== null}
                      onClick={() => void install(aiProvider.ai_provider_id)}
                      data-testid="ai-provider-install-button"
                    >
                      {busy && installBusy?.action === 'install'
                        ? t('settings.aiProviders.installing')
                        : t('settings.aiProviders.install')}
                    </button>
                  )}
                  {aiProvider.source === 'builtin' && !aiProvider.deprecated && aiProvider.installed
                    && versionInfo?.update_available && versionInfo.upgrade_supported && (
                    <button
                      type="button"
                      className="settings-btn ai-provider-upgrade-btn"
                      disabled={installBusy !== null || managementPending !== '' || form !== null}
                      onClick={() => void upgrade(aiProvider)}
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
                      disabled={installBusy !== null || managementPending !== '' || form !== null}
                      onClick={() => void uninstall(aiProvider)}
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
                    <div className="ai-provider-install-instructions">{aiProvider.install_instructions}</div>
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
                      className={`settings-btn AI Provider-${requestError.action}-retry-btn`}
                      disabled={installBusy !== null
                        || managementPending !== ''
                        || batchUpgrade !== null
                        || form !== null
                        || versionChecking
                        || (requestError.action === 'upgrade'
                          && (!versionInfo?.update_available || !versionInfo.upgrade_supported))}
                      onClick={() => retryInstallAction(aiProvider, requestError.action)}
                    >
                      {t('settings.aiProviders.request.retry')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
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
