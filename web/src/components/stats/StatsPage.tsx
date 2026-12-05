import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityDashboard, type Activity, type ActivityRows, type WorkspaceMetric } from './ActivityDashboard';
import { UsageDashboardPanel, type UsageDashboard, type UsageAIProvider } from './UsageDashboard';
import './StatsPage.css';
import './UsageDashboard.css';

type RangePreset = '24h' | '7d' | '30d' | '90d' | 'all' | 'custom';
const RANGES: RangePreset[] = ['24h', '7d', '30d', '90d', 'all', 'custom'];
const MODES = ['cost', 'tokens', 'duration', 'turns', 'tools', 'cache', 'workspaces'] as const;
type StatsMode = (typeof MODES)[number];
type WorkspaceOption = { id: string; title: string };

interface UsageReport extends ActivityRows {
  dashboard?: UsageDashboard;
  activity?: Activity;
  workspaces?: WorkspaceOption[];
  aiProviderIds?: string[];
  aiProviders?: Record<string, UsageAIProvider>;
  aiProviderError?: string;
  comparisonError?: string;
  failed?: boolean;
  error?: string;
}

interface StatsPageProps {
  currentWorkspaceId?: string;
  onJumpToWorkspace?: (workspaceId: string) => void;
  canReadAIProviders?: boolean;
}

function dateKey(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function StatsPage({ currentWorkspaceId, onJumpToWorkspace, canReadAIProviders = false }: StatsPageProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language;
  const [preset, setPreset] = useState<RangePreset>('30d');
  const [customFrom, setCustomFrom] = useState(() => dateKey(-29));
  const [customTo, setCustomTo] = useState(() => dateKey());
  const [mode, setMode] = useState<StatsMode>('cost');
  const [workspaceMetric, setWorkspaceMetric] = useState<WorkspaceMetric>('turns');
  const [workspaceId, setWorkspaceId] = useState('');
  const [aiProviderId, setAIProviderId] = useState('');
  const [workspaces, setWorkspaces] = useState<WorkspaceOption[]>([]);
  const [knownAIProviders, setKnownAIProviders] = useState<Record<string, UsageAIProvider>>({});
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ url: string; refresh: number; report?: UsageReport; error?: string }>();
  const customRangeRef = useRef<HTMLDivElement>(null);
  const revealCustomRange = useRef(false);

  const cost = mode === 'cost';
  const activityFilters = !cost && mode !== 'tokens';
  const params = new URLSearchParams();
  if (workspaceId) params.set('workspaceId', workspaceId);
  if (preset === 'all') params.set('all', '1');
  else if (preset === '24h') params.set('hours', '24');
  else if (preset === 'custom') {
    if (customFrom) params.set('from', customFrom);
    if (customTo) params.set('to', customTo);
  } else {
    params.set('from', dateKey(1 - Number.parseInt(preset, 10)));
    params.set('to', dateKey());
  }
  if (cost) {
    params.set('dashboard', '1');
  } else {
    params.set('activity', '1');
    if (aiProviderId) params.set('aiProviderId', aiProviderId);
    if (preset !== 'all') params.set('compare', '1');
  }
  const url = `/api/v1/stats/usage?${params}`;
  const current = result?.url === url ? result : undefined;
  const report = current?.report;
  const loading = current?.refresh !== refresh;
  const modeLabel = (item: StatsMode) => t(item === 'cost' || item === 'tokens' ? `stats.dashboard.${item}` : `stats.activity.label.${item}`);
  const rangeLabel = (range: RangePreset) => t(`stats.range${range === 'all' ? 'All' : range === 'custom' ? 'Custom' : range}`);
  const selectPreset = (range: RangePreset) => {
    if (range === preset) return;
    revealCustomRange.current = range === 'custom';
    setPreset(range);
  };

  useEffect(() => {
    if (!revealCustomRange.current || preset !== 'custom') return;
    // The AI Provider filter can change the scroll position when the new report arrives.
    customRangeRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (!loading) revealCustomRange.current = false;
  }, [loading, preset]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { 'Accept-Language': locale } });
        const body = await response.text();
        const detail = `GET ${url}\nHTTP ${response.status}\n${body}`;
        if (!response.ok) throw new Error(detail);
        let data: UsageReport;
        try {
          data = JSON.parse(body) as UsageReport;
        } catch (error) {
          throw new Error(`${detail}\n${String(error)}`);
        }
        if (data.failed || data.error) throw new Error(detail);
        if (cost ? !data.dashboard : !data.activity) {
          throw new Error(`${t('stats.activity.unavailable')}\n${detail}`);
        }
        if (controller.signal.aborted) return;
        setWorkspaces(data.workspaces ?? []);
        if (data.aiProviders) setKnownAIProviders((known) => ({ ...known, ...data.aiProviders }));
        setResult({ url, refresh, report: data });
      } catch (error) {
        if (controller.signal.aborted) return;
        const detail = error instanceof Error ? error.message : String(error);
        setResult((previous) => ({ url, refresh, report: previous?.url === url ? previous.report : undefined, error: detail }));
      }
    }
    void load();
    return () => controller.abort();
  }, [cost, locale, refresh, t, url]);

  const availableAIProviders = [...new Set([
    ...(report?.aiProviderIds ?? Object.keys(report?.dashboard?.aiProviders ?? {})).filter(Boolean),
    ...(aiProviderId ? [aiProviderId] : []),
  ])].sort();
  const scopes = workspaceId && !workspaces.some((option) => option.id === workspaceId)
    ? [...workspaces, { id: workspaceId, title: workspaceId }] : workspaces;
  const retry = () => setRefresh((revision) => revision + 1);
  const error = current?.error || report?.comparisonError || report?.aiProviderError;

  return (
    <main className="stats-page">
      <div className="stats-shell">
        <header className={`stats-toolbar usage-toolbar${activityFilters ? ' usage-activity-toolbar' : ''}`}>
          <div className="usage-mode-tabs stats-segmented usage-segmented" role="group" aria-label={t('stats.dashboard.view')}>
            {MODES.map((item) => <button type="button" key={item}
              className={`stats-segmented-btn ${mode === item ? 'active' : ''}`}
              aria-pressed={mode === item} onClick={() => setMode(item)}>{modeLabel(item)}</button>)}
          </div>
          <select className="usage-mode-menu" aria-label={t('stats.dashboard.view')} value={mode}
            onChange={(event) => setMode(event.target.value as StatsMode)}>
            {MODES.map((item) => <option key={item} value={item}>{modeLabel(item)}</option>)}
          </select>
          {activityFilters && <select className="usage-range-menu" aria-label={t('stats.rangeLabel')} value={preset}
            onChange={(event) => selectPreset(event.target.value as RangePreset)}>
            {RANGES.map((range) => <option key={range} value={range}>{rangeLabel(range)}</option>)}
          </select>}
          <div className="usage-scopes">
            <select aria-label={t('stats.kpi.workspaces')} value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)}>
              <option value="">{t('stats.dashboard.allWorkspaces')}</option>
              {scopes.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
            </select>
            {(availableAIProviders.length > 0 || aiProviderId) && <select aria-label={t('stats.dashboard.aiProvider')} value={aiProviderId}
              onChange={(event) => setAIProviderId(event.target.value)}>
              <option value="">{t('stats.dashboard.allAIProviders')}</option>
              {availableAIProviders.map((id) => <option key={id} value={id}>{knownAIProviders[id]?.displayName || id}</option>)}
            </select>}
          </div>
          <div className="usage-range stats-segmented usage-segmented" role="group" aria-label={t('stats.rangeLabel')}>
            {RANGES.map((range) => <button type="button" key={range}
              className={`stats-segmented-btn ${preset === range ? 'active' : ''}`}
              aria-pressed={preset === range} onClick={() => selectPreset(range)}>
              {rangeLabel(range)}
            </button>)}
          </div>
          {preset === 'custom' && <div className="stats-custom-range" ref={customRangeRef}>
            <label>{t('stats.customFrom')}
              <input type="date" value={customFrom} max={customTo || undefined}
                onChange={(event) => setCustomFrom(event.target.value)} />
            </label>
            <label>{t('stats.customTo')}
              <input type="date" value={customTo} min={customFrom || undefined}
                onChange={(event) => setCustomTo(event.target.value)} />
            </label>
          </div>}
          <button type="button" className="usage-refresh" aria-label={t('stats.dashboard.refresh')} title={t('stats.dashboard.refresh')}
            disabled={loading} onClick={retry}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 17.9 17" />
            </svg>
          </button>
        </header>

        <div className="stats-body" aria-busy={loading}>
          {loading && !report && <div className="stats-status" role="status">{t('stats.loading')}</div>}
          {error && (
            <div className="stats-status stats-error" role="alert">
              {[current?.error, report?.comparisonError, report?.aiProviderError].filter(Boolean).map((message, index) => (
                <div key={index}>{t('stats.fetchError', { message })}</div>
              ))}
              <button type="button" className="stats-retry-btn" onClick={retry}>{t('stats.retry')}</button>
            </div>
          )}
          {cost && report?.dashboard && <UsageDashboardPanel dashboard={report.dashboard} aiProviderId={aiProviderId}
            aiProviders={report.aiProviders} showIcons={canReadAIProviders} />}
          {!cost && report?.activity && <ActivityDashboard key={mode} activity={report.activity} rows={report} mode={mode}
            workspaceMetric={workspaceMetric} onWorkspaceMetricChange={setWorkspaceMetric}
            aiProviders={report.aiProviders} showIcons={canReadAIProviders} currentWorkspaceId={currentWorkspaceId} onOpenWorkspace={onJumpToWorkspace} />}
        </div>
      </div>
    </main>
  );
}
