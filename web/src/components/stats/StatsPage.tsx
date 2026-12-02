import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { formatStatsCount, formatStatsDuration } from '../../utils/statsFormat';
import { ConfigurationIcon } from '../ComposerIcons';
import { UsageDashboardPanel, type UsageDashboard, type UsageAgent } from './UsageDashboard';
import { UsageTrendChart } from './UsageTrendChart';
import './StatsPage.css';
import './UsageDashboard.css';

// Types mirroring the /api/v1/stats/usage response. The shapes intentionally
// mirror the Go-side structs (lowerCamel) so adding/removing a field on the
// backend is a single mechanical change here.
interface SectionTotals {
  totalMs: number;
  turnCount: number;
  assistantCount: number;
  thoughtCount: number;
  toolCallCount: number;
  tokens: TokenTotals;
}

interface TokenTotals {
  // `total` is the backend-computed display total. Provider details and the
  // estimate fields below explain that value; they must never be added to it.
  total: number;
  reported?: number;
  input?: number;
  output?: number;
  cachedRead?: number;
  cachedWrite?: number;
  reasoning?: number;
  imageEstimate?: number;
  estimated?: number;
  reportedTurns?: number;
  estimatedTurns?: number;
  assistant: number;
  thought: number;
  toolCall: number;
}

interface WorkspaceRow extends SectionTotals {
  workspaceId: string;
  workspaceName?: string;
  deleted?: boolean;
}

interface ModelRow extends SectionTotals {
  modelId: string;
  modelName?: string;
}

interface ToolRow {
  toolKey: string;
  count: number;
  totalMs: number;
}

interface DailyRow extends SectionTotals {
  date: string;
  models?: Record<string, SectionTotals>;
  modelNames?: Record<string, string>;
}

// PreviousTotals carries the equal-length preceding period's headline metrics
// so the overview cards can render period-over-period deltas. Present only
// when compare=1 and the range is bounded (not "All").
interface PreviousTotals {
  totalMs: number;
  turnCount: number;
  toolCallCount: number;
  tokensTotal: number;
  cacheHitRate?: number | null;
  workspaceCount: number;
}

interface UsageReport {
  range: {
    from: string;
    to: string;
  };
  byWorkspace: WorkspaceRow[];
  byModel: ModelRow[];
  byTool: ToolRow[];
  daily: DailyRow[];
  previous?: PreviousTotals;
  note: string;
  failed?: boolean;
  error?: string;
  dashboard?: UsageDashboard;
  workspaces?: { id: string; title: string }[];
  agents?: Record<string, UsageAgent>;
  agentError?: string;
}

type RangePreset = '24h' | '7d' | '30d' | '90d' | 'all' | 'custom';
const STATS_MODES = ['cost', 'tokens', 'activity'] as const;
type StatsMode = (typeof STATS_MODES)[number];
// TrendMetric is the metric the trend chart encodes. Scoped to the trend
// chart only; the KPI band and rank lists each show a fixed metric.
type TrendMetric = 'duration' | 'turns' | 'tokens' | 'cache';

const UNKNOWN_MODEL_ID = '__unknown_model__';
const API_UNKNOWN_MODEL_ID = '(unknown model)';
const TOTAL_SERIES_KEY = '__total__';
const TOP_N = 8;

// Total stays in the brand green; model lines use the same categorical order
// as iOS and resolve through theme-aware CSS variables.
const TOTAL_COLOR = 'var(--accent)';
const TREND_PALETTE = [
  'var(--chart-blue)',
  'var(--chart-orange)',
  'var(--chart-violet)',
  'var(--chart-rose)',
  'var(--chart-cyan)',
  'var(--chart-amber)',
  'var(--chart-graphite)',
];

function trendColor(idx: number): string {
  return TREND_PALETTE[idx % TREND_PALETTE.length];
}

function isUnknownModelLabel(value?: string): boolean {
  return !value || value === UNKNOWN_MODEL_ID || value === API_UNKNOWN_MODEL_ID;
}

interface StatsPageProps {
  currentWorkspaceId?: string;
  onJumpToWorkspace?: (workspaceId: string) => void;
  canReadAgents?: boolean;
}

// Shift today's date by `days` days into the past. Returned as YYYY-MM-DD in
// local time so it matches the server-side day key.
function shiftDate(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return formatDateKey(d);
}

function todayDateKey(): string {
  return shiftDate(0);
}

function presetRange(preset: RangePreset): { from: string; to: string } {
  const to = todayDateKey();
  switch (preset) {
    case '7d':
      return { from: shiftDate(6), to };
    case '30d':
      return { from: shiftDate(29), to };
    case '90d':
      return { from: shiftDate(89), to };
    case 'all':
      return { from: '', to: '' };
    default:
      return { from: shiftDate(6), to };
  }
}

// rangeDays returns the inclusive day span of a from/to pair, or 0 when either
// bound is missing (e.g. "All").
function rangeDays(from: string, to: string): number {
  const f = parseDateKey(from);
  const t = parseDateKey(to);
  if (!f || !t) return 0;
  return Math.round((t.getTime() - f.getTime()) / 86_400_000) + 1;
}

export function StatsPage({ currentWorkspaceId, onJumpToWorkspace, canReadAgents = false }: StatsPageProps) {
  const { t, i18n } = useTranslation();
  const [preset, setPreset] = useState<RangePreset>('30d');
  const [customFrom, setCustomFrom] = useState<string>(shiftDate(29));
  const [customTo, setCustomTo] = useState<string>(todayDateKey());
  const [trendMetric, setTrendMetric] = useState<TrendMetric>('tokens');
  const [mode, setMode] = useState<StatsMode>('cost');
  const [workspaceId, setWorkspaceId] = useState('');
  const [workspaceOptions, setWorkspaceOptions] = useState<NonNullable<UsageReport['workspaces']>>([]);
  const [agentId, setAgentId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const requestSeqRef = useRef(0);
  const lastSuccessfulReportRef = useRef<{ key: string; report: UsageReport } | null>(null);
  const activity = mode === 'activity';

  const fetchReport = useCallback(async (signal: AbortSignal) => {
    const requestSeq = requestSeqRef.current + 1;
    requestSeqRef.current = requestSeq;
    const shouldApply = () => requestSeqRef.current === requestSeq && !signal.aborted;
    const { from, to } = preset === 'custom' ? { from: customFrom, to: customTo } : presetRange(preset);
    const params = new URLSearchParams();
    if (workspaceId) params.set('workspaceId', workspaceId);
    if (preset === 'all') params.set('all', '1');
    if (preset === '24h') params.set('hours', '24');
    if (preset !== '24h' && from) params.set('from', from);
    if (preset !== '24h' && to) params.set('to', to);
    if (!activity) params.set('dashboard', '1');
    else if (preset !== 'all') params.set('compare', '1');
    const url = `/api/v1/stats/usage?${params}`;
    const cached = lastSuccessfulReportRef.current;
    setLoading(true);
    setError('');
    setReport(cached?.key === url ? cached.report : null);
    try {
      const res = await fetch(url, {
        signal,
        headers: { 'Accept-Language': i18n.resolvedLanguage || i18n.language },
      });
      const body = await res.text();
      if (!res.ok) {
        throw new Error(`GET ${url}\nHTTP ${res.status}\n${body}`);
      }
      const data = JSON.parse(body) as UsageReport;
      if (!shouldApply()) return;
      const normalized = {
        ...data,
        byWorkspace: data.byWorkspace || [],
        byModel: data.byModel || [],
        byTool: data.byTool || [],
        daily: data.daily || [],
      };
      if (data.failed || data.error) {
        setError(data.error || t('stats.unknownError'));
        return;
      }
      if (data.dashboard) setWorkspaceOptions(data.workspaces || []);
      lastSuccessfulReportRef.current = { key: url, report: normalized };
      setReport(normalized);
    } catch (err) {
      if (!shouldApply() || (err instanceof DOMException && err.name === 'AbortError')) return;
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      if (shouldApply()) setLoading(false);
    }
  }, [activity, customFrom, customTo, i18n.language, i18n.resolvedLanguage, preset, t, workspaceId]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchReport(controller.signal);
    return () => controller.abort();
  }, [fetchReport, refresh]);

  const isEmpty = !loading && !error && (!report || (
    report.byWorkspace.length === 0 &&
    report.byModel.length === 0 &&
    report.byTool.length === 0 &&
    report.daily.length === 0
  ));

  // KPI totals are summed from the workspace rows (one row per active
  // workspace), which already roll up every model + tool for that workspace.
  const kpis = useMemo(() => computeKpis(report), [report]);
  const periodDays = report ? rangeDays(report.range.from, report.range.to) : 0;
  const dashboard = activity ? undefined : report?.dashboard;
  const selectedAgent = agentId && dashboard?.agents[agentId] ? agentId : '';
  const legacy = activity || (!!report && !dashboard);
  const rangePresets: RangePreset[] = activity ? ['7d', '30d', '90d', 'all', 'custom'] : ['24h', '7d', '30d', '90d', 'all', 'custom'];

  return (
    <main className="stats-page">
      <div className="stats-shell">
        <header className="stats-toolbar usage-toolbar">
          <div className="usage-scopes">
            <select aria-label={t('stats.kpi.workspaces')} value={workspaceId} onChange={(e) => {
              setWorkspaceId(e.target.value);
              setAgentId('');
            }}>
              <option value="">{t('stats.dashboard.allWorkspaces')}</option>
              {workspaceOptions.map((option) => <option key={option.id} value={option.id}>{option.title}</option>)}
            </select>
            {!activity && dashboard && Object.keys(dashboard.agents).some(Boolean) && (
              <select aria-label={t('stats.dashboard.agent')} value={selectedAgent} onChange={(e) => setAgentId(e.target.value)}>
                <option value="">{t('stats.dashboard.allAgents')}</option>
                {Object.keys(dashboard.agents).filter(Boolean).sort().map((id) => (
                  <option key={id} value={id}>{report?.agents?.[id]?.displayName || id}</option>
                ))}
              </select>
            )}
          </div>
          <div className="usage-actions">
            <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.rangeLabel')}>
              {rangePresets.map((p) => (
                <button
                  type="button"
                  key={p}
                  className={`stats-segmented-btn ${preset === p ? 'active' : ''}`}
                  aria-pressed={preset === p}
                  onClick={() => setPreset(p)}
                >
                  {t(`stats.range${p === 'all' ? 'All' : p === 'custom' ? 'Custom' : p}`)}
                </button>
              ))}
            </div>
            <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.dashboard.view')}>
              {STATS_MODES.map((item) => (
                <button
                  type="button"
                  key={item}
                  className={`stats-segmented-btn ${mode === item ? 'active' : ''}`}
                  aria-pressed={mode === item}
                  onClick={() => {
                    if (item === 'activity' && preset === '24h') setPreset('30d');
                    setMode(item);
                  }}
                >{t(`stats.dashboard.${item}`)}</button>
              ))}
            </div>
            <button type="button" className="usage-refresh" aria-label={t('stats.dashboard.refresh')} title={t('stats.dashboard.refresh')}
              disabled={loading} onClick={() => setRefresh((revision) => revision + 1)}>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 7v5h-5M4 17v-5h5M6.1 7a7 7 0 0 1 11.5-1L20 9M4 15l2.4 3A7 7 0 0 0 17.9 17" />
              </svg>
            </button>
          </div>
          {preset === 'custom' && (
            <div className="stats-custom-range">
              <label>
                {t('stats.customFrom')}
                <input
                  type="date"
                  value={customFrom}
                  max={customTo || undefined}
                  onChange={(e) => setCustomFrom(e.target.value)}
                />
              </label>
              <label>
                {t('stats.customTo')}
                <input
                  type="date"
                  value={customTo}
                  min={customFrom || undefined}
                  onChange={(e) => setCustomTo(e.target.value)}
                />
              </label>
            </div>
          )}
        </header>

        <div className="stats-body">
          {loading && !report && <StatsSkeleton />}
          {error && (
            <div className="stats-status stats-error">
              <div>{t('stats.fetchError', { message: error })}</div>
              <button type="button" className="stats-retry-btn" onClick={() => setRefresh((revision) => revision + 1)}>
                {t('stats.retry')}
              </button>
            </div>
          )}
          {dashboard && mode !== 'activity' && (
            <UsageDashboardPanel dashboard={dashboard} metric={mode} agentId={selectedAgent}
              agents={report?.agents} agentError={report?.agentError} showIcons={canReadAgents} />
          )}
          {legacy && report && !report.dashboard && !isEmpty && (
            <KpiBand kpis={kpis} previous={report.previous} periodDays={periodDays} />
          )}
          {legacy && !loading && !error && isEmpty && (
            <div className="stats-empty">
              <div className="stats-empty-title">{t('stats.noDataInRange')}</div>
              <div className="stats-empty-hint">{t('stats.emptyHint')}</div>
            </div>
          )}
          {legacy && report && !report.dashboard && !isEmpty && (
            <>
              <TrendCard
                range={report.range}
                daily={report.daily}
                metric={trendMetric}
                onMetricChange={setTrendMetric}
              />
              <div className="stats-rank-grid">
                <ByWorkspaceRank
                  rows={report.byWorkspace}
                  currentWorkspaceId={currentWorkspaceId}
                  onJumpToWorkspace={onJumpToWorkspace}
                />
                <ByModelRank rows={report.byModel} />
                <ByToolRank rows={report.byTool} />
              </div>
            </>
          )}
        </div>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// KPI overview band
// ---------------------------------------------------------------------------

interface Kpis {
  totalMs: number;
  turnCount: number;
  tokensTotal: number;
  cacheHitRate: number | null;
  toolCallCount: number;
  workspaceCount: number;
}

function computeKpis(report: UsageReport | null): Kpis {
  const out: Kpis = { totalMs: 0, turnCount: 0, tokensTotal: 0, cacheHitRate: null, toolCallCount: 0, workspaceCount: 0 };
  if (!report) return out;
  const cacheTokens: TokenTotals = { total: 0, assistant: 0, thought: 0, toolCall: 0 };
  out.workspaceCount = report.byWorkspace.length;
  for (const ws of report.byWorkspace) {
    out.totalMs += ws.totalMs;
    out.turnCount += ws.turnCount;
    out.tokensTotal += ws.tokens.total;
    cacheTokens.reported = tokenCount(cacheTokens, 'reported') + tokenCount(ws.tokens, 'reported');
    cacheTokens.input = tokenCount(cacheTokens, 'input') + tokenCount(ws.tokens, 'input');
    cacheTokens.output = tokenCount(cacheTokens, 'output') + tokenCount(ws.tokens, 'output');
    cacheTokens.cachedRead = tokenCount(cacheTokens, 'cachedRead') + tokenCount(ws.tokens, 'cachedRead');
    cacheTokens.cachedWrite = tokenCount(cacheTokens, 'cachedWrite') + tokenCount(ws.tokens, 'cachedWrite');
    out.toolCallCount += ws.toolCallCount;
  }
  out.cacheHitRate = tokenCacheHitRate(cacheTokens);
  return out;
}

interface KpiCardSpec {
  key: string;
  label: string;
  value: string;
  current?: number;
  previous?: number;
}

function KpiBand({ kpis, previous, periodDays }: { kpis: Kpis; previous?: PreviousTotals; periodDays: number }) {
  const { t } = useTranslation();
  const cards: KpiCardSpec[] = [
    { key: 'duration', label: t('stats.kpi.duration'), value: formatStatsDuration(kpis.totalMs), current: kpis.totalMs, previous: previous?.totalMs },
    { key: 'turns', label: t('stats.kpi.turns'), value: formatStatsCount(kpis.turnCount), current: kpis.turnCount, previous: previous?.turnCount },
    { key: 'tokens', label: t('stats.kpi.tokens'), value: formatStatsCount(kpis.tokensTotal), current: kpis.tokensTotal, previous: previous?.tokensTotal },
    { key: 'toolCalls', label: t('stats.kpi.toolCalls'), value: formatStatsCount(kpis.toolCallCount), current: kpis.toolCallCount, previous: previous?.toolCallCount },
    { key: 'cache', label: t('stats.kpi.cache'), value: formatTokenCacheHitRate(kpis.cacheHitRate), current: kpis.cacheHitRate ?? undefined, previous: previous?.cacheHitRate ?? undefined },
    { key: 'workspaces', label: t('stats.kpi.workspaces'), value: formatStatsCount(kpis.workspaceCount), current: kpis.workspaceCount, previous: previous?.workspaceCount },
  ];
  return (
    <div className="stats-kpi-band">
      {cards.map((c) => (
        <div key={c.key} className="stats-kpi-card">
          <div className="stats-kpi-label">{c.label}</div>
          <div className="stats-kpi-value">{c.value}</div>
          <KpiDelta current={c.current} previous={c.previous} periodDays={periodDays} />
        </div>
      ))}
    </div>
  );
}

// KpiDelta renders the period-over-period change. We treat an increase as the
// accent (more usage is the expected "active" direction) and a decrease as
// neutral grey, deliberately avoiding red/green so the band stays calm.
function KpiDelta({ current, previous, periodDays }: { current?: number; previous?: number; periodDays: number }) {
  const { t } = useTranslation();
  if (current === undefined || previous === undefined) {
    return <div className="stats-kpi-delta stats-kpi-delta-empty">&nbsp;</div>;
  }
  if (previous === 0) {
    const label = current > 0
      ? t('stats.kpi.vsPrevious', { days: periodDays })
      : t('stats.kpi.noPrevious');
    return (
      <div className="stats-kpi-delta stats-kpi-delta-flat" title={label}>
        {current > 0 ? '—' : t('stats.kpi.noPrevious')}
      </div>
    );
  }
  const pct = ((current - previous) / previous) * 100;
  const up = pct >= 0;
  const rounded = Math.abs(pct) >= 100 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(0);
  return (
    <div
      className={`stats-kpi-delta ${up ? 'up' : 'down'}`}
      title={t('stats.kpi.vsPrevious', { days: periodDays })}
    >
      <span className="stats-kpi-delta-arrow">{up ? '▲' : '▼'}</span>
      {rounded}%
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared loading / value helpers
// ---------------------------------------------------------------------------

function StatsSkeleton() {
  return (
    <div className="stats-skeleton" aria-busy="true">
      <div className="stats-kpi-band">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="stats-kpi-card stats-skeleton-card">
            <div className="stats-skeleton-line short" />
            <div className="stats-skeleton-line tall" />
          </div>
        ))}
      </div>
      <div className="stats-card stats-skeleton-card">
        <div className="stats-skeleton-line short" />
        <div className="stats-skeleton-chart" />
      </div>
      <div className="stats-rank-grid">
        {[0, 1, 2].map((i) => (
          <div key={i} className="stats-card stats-skeleton-card">
            <div className="stats-skeleton-line short" />
            <div className="stats-skeleton-line" />
            <div className="stats-skeleton-line" />
            <div className="stats-skeleton-line" />
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Horizontal-bar rank lists (workspace / model / tool share one component)
// ---------------------------------------------------------------------------

type RankKind = 'workspace' | 'model' | 'tool';

interface RankItem {
  id: string;
  label: string;
  value: string;
  raw: number;
  deleted?: boolean;
  clickable?: boolean;
  current?: boolean;
}

function RankList({
  kind,
  title,
  items,
  overflowCount,
  onActivate,
  emptyText,
}: {
  kind: RankKind;
  title: string;
  items: RankItem[];
  overflowCount: number;
  onActivate?: (id: string) => void;
  emptyText: string;
}) {
  const { t } = useTranslation();
  const max = items.reduce((m, it) => Math.max(m, it.raw), 0);
  return (
    <section className={`stats-card stats-rank stats-rank-${kind}`}>
      <h3 className="stats-card-title stats-rank-title">
        <span className="stats-rank-icon" aria-hidden="true"><RankIcon kind={kind} /></span>
        {title}
      </h3>
      {items.length === 0 ? (
        <div className="stats-rank-empty">{emptyText}</div>
      ) : (
        <ul className="stats-rank-list">
          {items.map((item) => {
            const content = (
              <>
                <span className="stats-rank-label" title={item.label}>
                  {item.label}
                  {item.deleted && <span className="stats-rank-muted"> {t('stats.table.deletedSuffix')}</span>}
                </span>
                <span className="stats-rank-value">{item.value}</span>
                <span className="stats-rank-bar" aria-hidden="true">
                  <span className="stats-rank-fill" style={{ width: `${(item.raw / max) * 100}%` }} />
                </span>
              </>
            );
            const className = `stats-rank-row${item.current ? ' current' : ''}`;
            return (
              <li key={item.id}>
                {item.clickable && onActivate ? (
                  <button type="button" className={className} aria-current={item.current || undefined}
                    onClick={() => onActivate(item.id)}>
                    {content}
                  </button>
                ) : (
                  <div className={className}>{content}</div>
                )}
              </li>
            );
          })}
          {overflowCount > 0 && (
            <li className="stats-rank-overflow">{t('stats.chart.othersHidden', { count: overflowCount })}</li>
          )}
        </ul>
      )}
    </section>
  );
}

function RankIcon({ kind }: { kind: RankKind }) {
  if (kind === 'model') return <ConfigurationIcon kind="model" />;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === 'workspace' ? (
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
      ) : (
        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-7 7a2.1 2.1 0 0 1-3-3l7-7a6 6 0 0 1 7.9-7.9Z" />
      )}
    </svg>
  );
}

function ByWorkspaceRank({
  rows,
  currentWorkspaceId,
  onJumpToWorkspace,
}: {
  rows: WorkspaceRow[];
  currentWorkspaceId?: string;
  onJumpToWorkspace?: (workspaceId: string) => void;
}) {
  const { t } = useTranslation();
  const { items, overflow } = useMemo(() => {
    const sorted = rows
      .map((r) => ({
        id: r.workspaceId,
        label: r.workspaceName || r.workspaceId,
        raw: r.totalMs,
        value: formatStatsDuration(r.totalMs),
        deleted: r.deleted,
        clickable: Boolean(r.workspaceId && !r.deleted),
        current: currentWorkspaceId === r.workspaceId,
      }))
      .filter((it) => it.raw > 0)
      .sort((a, b) => (b.raw !== a.raw ? b.raw - a.raw : a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })));
    return { items: sorted.slice(0, TOP_N), overflow: Math.max(0, sorted.length - TOP_N) };
  }, [rows, currentWorkspaceId]);

  return (
    <RankList
      kind="workspace"
      title={t('stats.view.byWorkspace')}
      items={items}
      overflowCount={overflow}
      onActivate={onJumpToWorkspace}
      emptyText={t('stats.noDataInRange')}
    />
  );
}

function ByModelRank({ rows }: { rows: ModelRow[] }) {
  const { t } = useTranslation();
  const { items, overflow } = useMemo(() => {
    const sorted = rows
      .map((r) => {
        const raw = r.modelName || r.modelId;
        const label = isUnknownModelLabel(raw) ? t('stats.unknownModel') : (raw as string);
        return { id: r.modelId || UNKNOWN_MODEL_ID, label, raw: r.totalMs, value: formatStatsDuration(r.totalMs) };
      })
      .filter((it) => it.raw > 0)
      .sort((a, b) => (b.raw !== a.raw ? b.raw - a.raw : a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })));
    return { items: sorted.slice(0, TOP_N), overflow: Math.max(0, sorted.length - TOP_N) };
  }, [rows, t]);

  return (
    <RankList
      kind="model"
      title={t('stats.view.byModel')}
      items={items}
      overflowCount={overflow}
      emptyText={t('stats.noDataInRange')}
    />
  );
}

// Tool rank is fixed to call count (the most meaningful tool dimension), so it
// never depends on the trend chart's metric and never hits a "not collected"
// half-state for tokens.
function ByToolRank({ rows }: { rows: ToolRow[] }) {
  const { t } = useTranslation();
  const { items, overflow } = useMemo(() => {
    const sorted = rows
      .map((r) => ({ id: r.toolKey, label: r.toolKey, raw: r.count, value: formatStatsCount(r.count) }))
      .filter((it) => it.raw > 0)
      .sort((a, b) => (b.raw !== a.raw ? b.raw - a.raw : a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })));
    return { items: sorted.slice(0, TOP_N), overflow: Math.max(0, sorted.length - TOP_N) };
  }, [rows]);

  return (
    <RankList
      kind="tool"
      title={t('stats.view.byTool')}
      items={items}
      overflowCount={overflow}
      emptyText={t('stats.tools.noToolsInRange')}
    />
  );
}

// ---------------------------------------------------------------------------
// Trend chart (the only chart with an in-chart metric switch)
// ---------------------------------------------------------------------------

function pickTrendValue(row: SectionTotals, metric: TrendMetric): number | null {
  if (metric === 'duration') return row.totalMs;
  if (metric === 'turns') return row.turnCount;
  if (metric === 'tokens') return row.tokens.total;
  return tokenCacheHitRate(row.tokens);
}

function formatTrendValue(value: number | null, metric: TrendMetric): string {
  if (metric === 'cache') return formatTokenCacheHitRate(value);
  if (value === null) return '—';
  if (metric === 'duration') return formatStatsDuration(value);
  return formatStatsCount(value);
}

function tokenCount(tokens: TokenTotals | undefined, field: keyof TokenTotals): number {
  if (!tokens) return 0;
  const value = tokens[field];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

// Providers disagree on whether `input` already includes cache reads/writes.
// `reported - output` is the common provider-input total across both shapes;
// the remaining candidates keep partial third-party reports useful and ensure
// a malformed sample can never render a hit rate above 100%.
function tokenCacheHitRate(tokens: TokenTotals | undefined): number | null {
  const reported = tokenCount(tokens, 'reported');
  const output = tokenCount(tokens, 'output');
  const input = tokenCount(tokens, 'input');
  const cachedRead = tokenCount(tokens, 'cachedRead');
  const cachedWrite = tokenCount(tokens, 'cachedWrite');
  const providerInput = Math.max(0, reported - output, input, cachedRead + cachedWrite);
  if (providerInput <= 0) return null;
  return Math.min(1, cachedRead / providerInput);
}

function formatTokenCacheHitRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

function trendTitleKey(metric: TrendMetric): string {
  if (metric === 'tokens') return 'stats.view.dailyTokens';
  if (metric === 'cache') return 'stats.view.dailyCache';
  return 'stats.view.trend';
}

function emptySectionTotals(): SectionTotals {
  return {
    totalMs: 0,
    turnCount: 0,
    assistantCount: 0,
    thoughtCount: 0,
    toolCallCount: 0,
    tokens: {
      total: 0,
      reported: 0,
      input: 0,
      output: 0,
      cachedRead: 0,
      cachedWrite: 0,
      reasoning: 0,
      imageEstimate: 0,
      estimated: 0,
      reportedTurns: 0,
      estimatedTurns: 0,
      assistant: 0,
      thought: 0,
      toolCall: 0,
    },
  };
}

interface TokenCoverage {
  totalTurns: number;
  reportedTurns: number;
  estimatedTurns: number;
  reportedPercent: number;
  estimatedPercent: number;
  reportedTokens: number;
  estimatedTokens: number;
}

// The backend classifies every recorded turn as either vendor-reported or
// locally estimated, so the two counters always add up to turnCount.
function computeTokenCoverage(rows: SectionTotals[]): TokenCoverage {
  let totalTurns = 0;
  let reportedTurns = 0;
  let estimatedTurns = 0;
  let reportedTokens = 0;
  let estimatedTokens = 0;
  for (const row of rows) {
    totalTurns += Math.max(0, row.turnCount || 0);
    reportedTurns += tokenCount(row.tokens, 'reportedTurns');
    estimatedTurns += tokenCount(row.tokens, 'estimatedTurns');
    reportedTokens += tokenCount(row.tokens, 'reported');
    estimatedTokens += tokenCount(row.tokens, 'estimated');
  }
  const reportedPercent = totalTurns > 0 ? Math.round((reportedTurns / totalTurns) * 100) : 0;
  const estimatedPercent = totalTurns > 0 ? Math.max(0, 100 - reportedPercent) : 0;
  return { totalTurns, reportedTurns, estimatedTurns, reportedPercent, estimatedPercent, reportedTokens, estimatedTokens };
}

// TokenSourceSummary makes the mutually exclusive source split explicit. Token
// amounts are primary, while execution counts explain the coverage of each
// source. This avoids presenting vendor details as values to add together.
function TokenSourceSummary({
  coverage,
  compact = false,
  titleKey = 'stats.tokens.sourceTitle',
}: {
  coverage: TokenCoverage;
  compact?: boolean;
  titleKey?: string;
}) {
  const { t } = useTranslation();
  const sources = [
    {
      key: 'reported',
      label: t('stats.tokens.modelReported'),
      description: t('stats.tokens.modelReportedHint'),
      tokens: coverage.reportedTokens,
      turns: coverage.reportedTurns,
      percent: coverage.reportedPercent,
    },
    {
      key: 'estimated',
      label: t('stats.tokens.quartetEstimated'),
      description: t('stats.tokens.quartetEstimatedHint'),
      tokens: coverage.estimatedTokens,
      turns: coverage.estimatedTurns,
      percent: coverage.estimatedPercent,
    },
  ];
  return (
    <section className={`stats-token-source ${compact ? 'compact' : ''}`} aria-label={t(titleKey)}>
      <div className="stats-token-source-head">
        <span>{t(titleKey)}</span>
        <span>{coverage.totalTurns > 0
          ? t('stats.tokens.executionCount', { count: coverage.totalTurns, formattedCount: formatStatsCount(coverage.totalTurns) })
          : t('stats.tokens.coverageUnavailable')}</span>
      </div>
      {coverage.totalTurns > 0 && (
        <div
          className="stats-token-source-bar"
          role="img"
          aria-label={t('stats.tokens.sourceBarAriaLabel', { reported: coverage.reportedPercent, estimated: coverage.estimatedPercent })}
        >
          <span className="reported" style={{ width: `${coverage.reportedPercent}%` }} />
          <span className="estimated" style={{ width: `${coverage.estimatedPercent}%` }} />
        </div>
      )}
      <div className="stats-token-source-grid">
        {sources.map((source) => (
          <div key={source.key} className={`stats-token-source-card ${source.key}`}>
            <div className="stats-token-source-card-head">
              <span className="stats-token-source-name"><i aria-hidden="true" />{source.label}</span>
              <strong>{formatStatsCount(source.tokens)}</strong>
            </div>
            <div className="stats-token-source-meta">
              {t('stats.tokens.sourceCoverage', { count: source.turns, formattedCount: formatStatsCount(source.turns), percent: source.percent })}
            </div>
            {!compact && <div className="stats-token-source-description">{source.description}</div>}
          </div>
        ))}
      </div>
    </section>
  );
}

// Fields rendered by the daily token panel, in the same order as the iOS
// client's day detail. Every field is shown even when zero so the grid keeps a
// stable shape while switching between selected days.
const TOKEN_DAY_FIELDS: Array<{ field: keyof TokenTotals; labelKey: string }> = [
  { field: 'input', labelKey: 'stats.tokens.input' },
  { field: 'output', labelKey: 'stats.tokens.output' },
  { field: 'cachedRead', labelKey: 'stats.tokens.cachedRead' },
  { field: 'cachedWrite', labelKey: 'stats.tokens.cachedWrite' },
  { field: 'reasoning', labelKey: 'stats.tokens.reasoning' },
  { field: 'imageEstimate', labelKey: 'stats.tokens.imageEstimate' },
];

interface TrendDayEntry {
  id: string;
  label: string;
  value: number;
  color: string;
  isTotal: boolean;
}

// TokenDayPanel keeps the selected day's full breakdown in the document flow,
// matching iOS. It never appears as a pointer-following overlay.
function TokenDayPanel({ day, modelEntries }: { day: DailyRow; modelEntries: TrendDayEntry[] }) {
  const { t } = useTranslation();
  const coverage = useMemo(() => computeTokenCoverage([day]), [day]);
  const total = tokenCount(day.tokens, 'total');
  const cacheHitRate = tokenCacheHitRate(day.tokens);
  return (
    <section
      className="stats-token-day"
      aria-label={t('stats.tokens.dayPanelAriaLabel', { date: day.date, value: formatStatsCount(total) })}
    >
      <div className="stats-token-day-head">
        <div className="stats-token-day-heading">
          <span className="stats-token-day-title">{t('stats.tokens.dayPanelTitle')}</span>
          <span className="stats-token-day-date">{day.date}</span>
        </div>
        <div className="stats-token-day-summary">
          <div className="stats-token-day-total">
            <span className="stats-token-day-total-label">{t('stats.table.tokenTotal')}</span>
            <strong className="stats-token-day-total-value">{formatStatsCount(total)}</strong>
            <span className="stats-token-day-turns">
              {t('stats.table.turns')} {formatStatsCount(Math.max(0, day.turnCount || 0))}
            </span>
          </div>
          <div className="stats-token-day-cache-rate">
            <span>{t('stats.tokens.cacheHitRate')}</span>
            <strong>{formatTokenCacheHitRate(cacheHitRate)}</strong>
          </div>
        </div>
      </div>
      <TokenSourceSummary coverage={coverage} compact titleKey="stats.tokens.daySourceTitle" />
      {modelEntries.length > 0 && (
        <>
          <div className="stats-token-day-section">{t('stats.tokens.modelBreakdown')}</div>
          <div className="stats-trend-day-entries">
            {modelEntries.map((entry) => (
              <div key={entry.id} className="stats-trend-day-row">
                <span className="stats-trend-day-label">
                  <i aria-hidden="true" style={{ background: entry.color }} />
                  {entry.label}
                </span>
                <strong>{formatStatsCount(entry.value)}</strong>
              </div>
            ))}
          </div>
        </>
      )}
      <div className="stats-token-day-section">{t('stats.tokens.detailsSection')}</div>
      <div className="stats-token-day-hint">{t('stats.tokens.detailsHint')}</div>
      <div className="stats-token-day-grid">
        {TOKEN_DAY_FIELDS.map(({ field, labelKey }) => (
          <div key={field} className="stats-token-day-cell">
            <span className="stats-token-day-cell-label">{t(labelKey)}</span>
            <strong className="stats-token-day-cell-value">{formatStatsCount(tokenCount(day.tokens, field))}</strong>
          </div>
        ))}
      </div>
      <div className="stats-token-day-hint">{t('stats.tokens.cacheHitRateHint')}</div>
    </section>
  );
}

function TrendDayPanel({ day, metric, entries }: { day: DailyRow; metric: TrendMetric; entries: TrendDayEntry[] }) {
  const { t } = useTranslation();
  return (
    <section className="stats-trend-day-detail" aria-label={t('stats.trend.dayDetailAriaLabel', { date: day.date })}>
      <div className="stats-trend-day-date">{day.date}</div>
      {entries.length === 0 ? (
        <div className="stats-trend-day-empty">
          {t(metric === 'cache' ? 'stats.tokens.cacheDayUnavailable' : 'stats.noDataInRange')}
        </div>
      ) : (
        <div className="stats-trend-day-entries">
          {entries.map((entry) => (
            <div key={entry.id} className={`stats-trend-day-row ${entry.isTotal ? 'total' : ''}`}>
              <span className="stats-trend-day-label">
                <i aria-hidden="true" style={{ background: entry.color }} />
                {entry.label}
              </span>
              <strong>{formatTrendValue(entry.value, metric)}</strong>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function parseDateKey(dateKey: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function formatDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function addDays(d: Date, days: number): Date {
  const next = new Date(d);
  next.setDate(next.getDate() + days);
  return next;
}

function fillDailyRange(daily: DailyRow[], range?: { from: string; to: string }): DailyRow[] {
  if (!range?.from || !range?.to) return daily;
  const from = parseDateKey(range.from);
  const to = parseDateKey(range.to);
  if (!from || !to || from > to) return daily;
  const byDate = new Map(daily.map((row) => [row.date, row]));
  const out: DailyRow[] = [];
  for (let cur = from; cur <= to; cur = addDays(cur, 1)) {
    const key = formatDateKey(cur);
    out.push(byDate.get(key) || { date: key, ...emptySectionTotals(), models: {}, modelNames: {} });
  }
  return out;
}

interface TrendSegment {
  modelId: string;
  value: number;
}

function trendSegments(day: DailyRow, metric: TrendMetric): TrendSegment[] {
  const total = pickTrendValue(day, metric);
  const segments: TrendSegment[] = [];

  // Cache hit rates are ratios, so each model is plotted independently. They
  // must not be summed or assigned a residual as additive metrics are.
  if (metric === 'cache') {
    if (day.models) {
      for (const [mid, st] of Object.entries(day.models)) {
        const value = pickTrendValue(st, metric);
        if (value !== null) segments.push({ modelId: isUnknownModelLabel(mid) ? UNKNOWN_MODEL_ID : mid, value });
      }
    } else if (total !== null) {
      segments.push({ modelId: UNKNOWN_MODEL_ID, value: total });
    }
    return segments;
  }

  const numericTotal = total ?? 0;
  let modelTotal = 0;
  if (day.models) {
    for (const [mid, st] of Object.entries(day.models)) {
      const value = pickTrendValue(st, metric) ?? 0;
      modelTotal += value;
      if (value > 0) segments.push({ modelId: isUnknownModelLabel(mid) ? UNKNOWN_MODEL_ID : mid, value });
    }
    const residual = numericTotal - modelTotal;
    if (residual > 0) segments.push({ modelId: UNKNOWN_MODEL_ID, value: residual });
  } else if (numericTotal > 0) {
    segments.push({ modelId: UNKNOWN_MODEL_ID, value: numericTotal });
  }
  return segments;
}

function TrendCard({
  range,
  daily,
  metric,
  onMetricChange,
}: {
  range?: { from: string; to: string };
  daily: DailyRow[];
  metric: TrendMetric;
  onMetricChange: (m: TrendMetric) => void;
}) {
  const { t, i18n } = useTranslation();
  const [hiddenModels, setHiddenModels] = useState<Set<string>>(() => new Set());
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const filledDaily = useMemo(() => fillDailyRange(daily, range), [daily, range]);
  const selectedDayIndex = useMemo(() => {
    if (filledDaily.length === 0) return -1;
    const explicitIndex = selectedDate ? filledDaily.findIndex((day) => day.date === selectedDate) : -1;
    if (explicitIndex >= 0) return explicitIndex;
    const todayIndex = filledDaily.findIndex((day) => day.date === todayDateKey());
    return todayIndex >= 0 ? todayIndex : filledDaily.length - 1;
  }, [filledDaily, selectedDate]);
  const selectedDay = selectedDayIndex >= 0 ? filledDaily[selectedDayIndex] : undefined;
  const dailySegments = useMemo(
    () => filledDaily.map((day) => trendSegments(day, metric)),
    [filledDaily, metric],
  );
  const totalSeries = useMemo(
    () => filledDaily.map((day) => pickTrendValue(day, metric)),
    [filledDaily, metric],
  );
  const { models, palette } = useMemo(() => {
    const modelSet = new Set<string>();
    for (const segs of dailySegments) segs.forEach((seg) => modelSet.add(seg.modelId));
    const models = Array.from(modelSet).sort();
    const palette = models.map((_, i) => trendColor(i));
    return { models, palette };
  }, [dailySegments]);
  const modelNames = useMemo(() => {
    const out = new Map<string, string>();
    for (const day of filledDaily) {
      if (!day.modelNames) continue;
      for (const [modelId, modelName] of Object.entries(day.modelNames)) {
        out.set(isUnknownModelLabel(modelId) ? UNKNOWN_MODEL_ID : modelId, modelName);
      }
    }
    return out;
  }, [filledDaily]);
  const allSeriesKeys = useMemo(() => [TOTAL_SERIES_KEY, ...models], [models]);
  const effectiveHiddenModels = useMemo(() => {
    if (allSeriesKeys.length > 0 && allSeriesKeys.every((k) => hiddenModels.has(k))) return new Set<string>();
    return hiddenModels;
  }, [allSeriesKeys, hiddenModels]);
  const seriesByModel = useMemo(() => {
    const out = new Map<string, Array<number | null>>();
    for (const m of models) out.set(m, new Array(filledDaily.length).fill(metric === 'cache' ? null : 0));
    dailySegments.forEach((segs, dayIdx) => {
      for (const seg of segs) {
        const arr = out.get(seg.modelId);
        if (arr) arr[dayIdx] = seg.value;
      }
    });
    return out;
  }, [models, dailySegments, filledDaily.length, metric]);
  const series = [
    { id: TOTAL_SERIES_KEY, color: TOTAL_COLOR, values: totalSeries },
    ...models.map((id, index) => ({ id, color: palette[index], values: seriesByModel.get(id) ?? [] })),
  ];
  const hasTrendData = series.some((entry) => entry.values.some((value) =>
    metric === 'cache' ? value !== null : (value ?? 0) > 0,
  ));
  const formatModelLabel = (modelId: string) => {
    if (isUnknownModelLabel(modelId)) return t('stats.unknownModel');
    const label = modelNames.get(modelId) || modelId;
    return isUnknownModelLabel(label) ? t('stats.unknownModel') : label;
  };
  const selectedEntries: TrendDayEntry[] = [];
  if (selectedDay) {
    const totalValue = pickTrendValue(selectedDay, metric);
    if (totalValue !== null) {
      selectedEntries.push({
        id: TOTAL_SERIES_KEY,
        label: t('stats.chart.totalLabel'),
        value: totalValue,
        color: TOTAL_COLOR,
        isTotal: true,
      });
    }
    for (const segment of dailySegments[selectedDayIndex] || []) {
      const modelIndex = models.indexOf(segment.modelId);
      selectedEntries.push({
        id: segment.modelId,
        label: formatModelLabel(segment.modelId),
        value: segment.value,
        color: palette[modelIndex],
        isTotal: false,
      });
    }
  }

  const monthDay = new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, { month: 'short', day: 'numeric' });

  const toggleModel = (id: string) => {
    setHiddenModels((hidden) => {
      const next = new Set(allSeriesKeys.every((key) => hidden.has(key)) ? [] : hidden);
      if (next.delete(id)) return next;
      if (allSeriesKeys.some((key) => key !== id && !next.has(key))) next.add(id);
      return next;
    });
  };

  return (
    <section className="stats-card stats-trend usage-chart">
      <div className="stats-card-head">
        <h2>{t(trendTitleKey(metric))}</h2>
        <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.metric.selectorLabel')}>
          {(['duration', 'turns', 'tokens', 'cache'] as TrendMetric[]).map((item) => (
            <button key={item} type="button" className={`stats-segmented-btn ${metric === item ? 'active' : ''}`}
              onClick={() => onMetricChange(item)} aria-pressed={metric === item}>
              {t(`stats.metric.${item}`)}
            </button>
          ))}
        </div>
      </div>
      {metric === 'cache' && <div className="stats-cache-note" role="note">{t('stats.tokens.cacheHitRateHint')}</div>}
      {hasTrendData ? (
        <UsageTrendChart
          label={t('stats.trend.chartAriaLabel')}
          periods={filledDaily.map((day, index) => {
            const date = parseDateKey(day.date);
            return {
              key: day.date,
              label: date ? monthDay.format(date) : day.date,
              ariaLabel: t('stats.trend.dayAriaLabel', {
                date: day.date,
                metric: t(`stats.metric.${metric}`),
                value: formatTrendValue(totalSeries[index], metric),
              }),
            };
          })}
          series={series.filter((entry) => !effectiveHiddenModels.has(entry.id))}
          selectedIndex={selectedDayIndex}
          onSelect={(index) => setSelectedDate(filledDaily[index].date)}
          formatAxis={(value) => formatTrendValue(value, metric)}
          axisWidth={metric === 'duration' ? 72 : undefined}
          minimumStep={metric === 'duration' ? 1_000 : undefined}
          axisMaximum={metric === 'cache' ? 1 : undefined}
        />
      ) : (
        <p className="usage-chart-empty usage-muted">
          {t(metric === 'cache' ? 'stats.tokens.cacheUnavailable' : 'stats.noDataInRange')}
        </p>
      )}
      {selectedDay && (metric === 'tokens' ? (
        <TokenDayPanel day={selectedDay} modelEntries={selectedEntries.filter((entry) => !entry.isTotal)} />
      ) : hasTrendData && (
        <TrendDayPanel day={selectedDay} metric={metric} entries={selectedEntries} />
      ))}
      {hasTrendData && (
        <div className="stats-trend-legend">
          {series.map(({ id, color }) => {
            const visible = !effectiveHiddenModels.has(id);
            const label = id === TOTAL_SERIES_KEY ? t('stats.chart.totalLabel') : formatModelLabel(id);
            return (
              <button key={id} type="button" className={`stats-trend-legend-item${visible ? '' : ' muted'}`}
                aria-pressed={visible} onClick={() => toggleModel(id)} title={label}>
                <span className="usage-dot" style={{ backgroundColor: color }} aria-hidden="true" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
