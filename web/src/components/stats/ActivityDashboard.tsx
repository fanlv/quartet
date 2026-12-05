import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatStatsCount as count, formatStatsDuration as duration, usagePeriodFormatter } from '../../utils/statsFormat';
import { workspaceColor } from '../../utils/workspace';
import { UsageAIProviderIcon, type UsageAIProvider } from './UsageDashboard';
import { UsageTrendChart } from './UsageTrendChart';

export type ActivityMode = 'tokens' | 'duration' | 'turns' | 'tools' | 'cache' | 'workspaces';
const WORKSPACE_METRICS = ['turns', 'tokens', 'tools'] as const;
export type WorkspaceMetric = (typeof WORKSPACE_METRICS)[number];
type WorkspaceColumn = WorkspaceMetric | 'duration';
type Group = 'models' | 'workspaces' | 'tools' | 'periods';

interface TokenTotals {
  total: number;
  reported?: number;
  estimated?: number;
  reportedTurns?: number;
  estimatedTurns?: number;
  input?: number;
  output?: number;
  cachedRead?: number;
  cachedWrite?: number;
  reasoning?: number;
  imageEstimate?: number;
}

interface Totals {
  totalMs: number;
  turnCount: number;
  toolCallCount: number;
  tokens: TokenTotals;
}

interface Workspace extends Totals {
  workspaceId: string;
  workspaceName?: string;
  deleted?: boolean;
}

type WorkspaceIdentity = Pick<Workspace, 'workspaceId' | 'workspaceName' | 'deleted'>;

interface Model extends Totals {
  modelId: string;
  modelName?: string;
}

interface Tool {
  toolKey: string;
  count: number;
  totalMs: number;
}

interface ActivityPeriod {
  startAt: number;
  date: string;
  totals: Totals;
  models?: Record<string, Totals>;
  aiProviderTokens?: Record<string, number>;
  workspaces?: Workspace[];
  tools?: Tool[];
  partial?: boolean;
  detailedTurns: number;
}

export interface Activity {
  hourly: boolean;
  totals: Totals;
  periods: ActivityPeriod[];
  aiProviderTokens: Record<string, number>;
  sessions?: number;
  partial?: boolean;
  detailedTurns: number;
}

export interface ActivityRows {
  byWorkspace: Workspace[];
  byModel: Model[];
  byTool: Tool[];
  previous?: {
    totalMs: number;
    turnCount: number;
    tokensTotal: number;
    toolCallCount: number;
    cacheHitRate?: number | null;
    workspaceCount: number;
    partial?: boolean;
  };
}

const COLORS = ['var(--chart-blue)', 'var(--chart-orange)', 'var(--chart-violet)', 'var(--chart-rose)', 'var(--chart-cyan)', 'var(--chart-amber)'];
const GROUPED_COLORS = [...COLORS, 'var(--chart-graphite)', 'var(--accent-deep)', 'var(--danger)', 'var(--chart-lime)'];
const GROUPS: Record<ActivityMode, Group[]> = {
  tokens: ['models', 'periods'],
  duration: ['models', 'workspaces'],
  turns: ['workspaces', 'models'],
  tools: ['tools'],
  cache: ['models'],
  workspaces: ['workspaces'],
};

function providerInput(tokens: TokenTotals) {
  return Math.max(0, (tokens.reported ?? 0) - (tokens.output ?? 0), tokens.input ?? 0,
    Math.max(0, tokens.cachedRead ?? 0) + Math.max(0, tokens.cachedWrite ?? 0));
}

function cacheRate(tokens: TokenTotals) {
  const input = providerInput(tokens);
  return input > 0 ? Math.min(1, Math.max(0, tokens.cachedRead ?? 0) / input) : null;
}

function metric(totals: Totals, mode: ActivityMode, workspaceCount = 0): number | null {
  switch (mode) {
    case 'tokens': return totals.tokens.total;
    case 'duration': return totals.totalMs;
    case 'turns': return totals.turnCount;
    case 'tools': return totals.toolCallCount;
    case 'cache': return cacheRate(totals.tokens);
    case 'workspaces': return workspaceCount;
  }
}

function hasTiming(value: { partial?: boolean; detailedTurns: number }) {
  return !value.partial || value.detailedTurns > 0;
}

function needsTiming(mode: ActivityMode) {
  return mode === 'duration' || mode === 'tools';
}

function periodValue(period: ActivityPeriod, mode: ActivityMode) {
  if (period.partial && !period.workspaces?.length) return null;
  if (needsTiming(mode) && !hasTiming(period)) return null;
  return metric(period.totals, mode);
}

function groupWorkspaceUsage(periods: ActivityPeriod[], summary: Workspace[]) {
  const byId = new Map(summary.map((row) => [row.workspaceId, row]));
  const byName = new Map(summary.filter((row) => row.workspaceName).map((row) => [row.workspaceName, row]));
  const identities = new Map<string, WorkspaceIdentity>();
  const byPeriod = periods.map((period) => {
    const grouped = new Map<string, Workspace[]>();
    for (const workspace of period.workspaces ?? []) {
      // The range summary can bind historical IDs to a current workspace by name.
      const row = byId.get(workspace.workspaceId) ?? byName.get(workspace.workspaceName);
      const id = row?.workspaceId ?? workspace.workspaceId;
      identities.set(id, {
        workspaceId: id, workspaceName: row?.workspaceName || workspace.workspaceName || identities.get(id)?.workspaceName,
        deleted: row ? row.deleted : true,
      });
      const entries = grouped.get(id);
      if (entries) entries.push(workspace);
      else grouped.set(id, [workspace]);
    }
    return grouped;
  });
  return { identities, byPeriod };
}

function workspaceValue(entries: Workspace[], key: ActivityMode) {
  return entries.reduce((sum, entry) => sum + (metric(entry, key) ?? 0), 0);
}

function modelName(id: string, unknown: string) {
  return !id || id === '(unknown model)' || id === '__unknown_model__' ? unknown : id;
}

interface ActivitySeries {
  id: string;
  title: string;
  color: string;
  values: (number | null)[];
}

function periodModelIds(periods: ActivityPeriod[]) {
  return [...new Set(periods.flatMap((period) => Object.keys(period.models ?? {})))].sort();
}

function modelSeries(periods: ActivityPeriod[], mode: 'duration' | 'cache', title: (id: string) => string): ActivitySeries[] {
  return periodModelIds(periods).map((id, index) => ({
    id: `model:${id}`, title: title(id), color: GROUPED_COLORS[index % GROUPED_COLORS.length],
    values: periods.map((period) => {
      const row = period.models && Object.hasOwn(period.models, id) ? period.models[id] : undefined;
      if (mode === 'cache') return row ? cacheRate(row.tokens) : null;
      if (period.partial && (!row || !hasTiming(period))) return null;
      return row?.totalMs ?? 0;
    }),
  }));
}

function toolSeries(periods: ActivityPeriod[], tools: Tool[]): ActivitySeries[] {
  const topTools = tools.filter((tool) => tool.count > 0).sort((a, b) => b.count - a.count).slice(0, 10);
  const counts = periods.map((period) => new Map(period.tools?.map((tool) => [tool.toolKey, tool.count])));
  return topTools.map(({ toolKey }, index) => ({
    id: `tool:${toolKey}`, title: toolKey, color: GROUPED_COLORS[index],
    values: periods.map((period, i) => counts[i].get(toolKey) ?? (period.partial ? null : 0)),
  }));
}

const TOKEN_FIELDS = ['input', 'output', 'cachedRead', 'cachedWrite', 'reasoning', 'imageEstimate'] as const;

function TokenComposition({ totals }: { totals: Totals }) {
  const { t, i18n } = useTranslation();
  const { tokens, turnCount } = totals;
  const reported = tokens.reported ?? 0;
  const estimated = tokens.estimated ?? 0;
  const reportedTurns = tokens.reportedTurns ?? 0;
  const estimatedTurns = tokens.estimatedTurns ?? 0;
  const unknown = Math.max(0, tokens.total - reported - estimated);
  const unknownTurns = Math.max(0, turnCount - reportedTurns - estimatedTurns);
  const pct = new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language, { style: 'percent', maximumFractionDigits: 1 });
  const sources = [
    [t('stats.tokens.modelReported'), reported, reportedTurns, 'var(--accent)'],
    [t('stats.tokens.quartetEstimated'), estimated, estimatedTurns, 'var(--chart-blue)'],
    ...(unknown || unknownTurns ? [[t('stats.activity.unknownSource'), unknown, unknownTurns, 'var(--muted)'] as const] : []),
  ] as const;
  return <>
    <h3>{t('stats.tokens.sourceTitle')}</h3>
    {turnCount > 0 && <div className="usage-stack" aria-hidden="true">
      {sources.map(([label, , turns, color]) => turns > 0 && <span key={label} style={{ flexGrow: turns / turnCount, backgroundColor: color }} />)}
    </div>}
    <dl className="usage-totals usage-token-sources">
      {sources.map(([label, amount, turns, color]) => <div key={label}>
        <dt className="usage-detail-label"><span className="usage-dot" style={{ backgroundColor: color }} />{label}</dt>
        <dd>{count(amount)} Token</dd>
        {turnCount > 0 && <dd className="usage-source-turns">{count(turns)} Turn · {pct.format(turns / turnCount)}</dd>}
      </div>)}
    </dl>
    <h3>{t('stats.tokens.detailsSection')}</h3>
    <dl className="usage-totals">
      {TOKEN_FIELDS.map((key) => <div key={key}><dt>{t(`stats.tokens.${key}`)}</dt><dd>{count(tokens[key] ?? 0)}</dd></div>)}
    </dl>
    <p className="usage-muted usage-note">{t('stats.tokensLocalEstimateNote')}</p>
  </>;
}

interface DetailRow {
  id: string | number;
  title: string;
  value: number | null;
  totals?: Totals;
  toolMs?: number;
  workspace?: WorkspaceIdentity;
  workspaceEntries?: Workspace[];
}

export function ActivityDashboard({ activity, rows, mode, workspaceMetric, onWorkspaceMetricChange, aiProviders, showIcons, currentWorkspaceId, onOpenWorkspace }: {
  activity: Activity;
  rows: ActivityRows;
  mode: ActivityMode;
  workspaceMetric: WorkspaceMetric;
  onWorkspaceMetricChange: (metric: WorkspaceMetric) => void;
  aiProviders?: Record<string, UsageAIProvider>;
  showIcons: boolean;
  currentWorkspaceId?: string;
  onOpenWorkspace?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [group, setGroup] = useState<Group>(GROUPS[mode][0]);
  const [tokenTrend, setTokenTrend] = useState<'aiProviders' | 'models'>('aiProviders');
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [startAt, setStartAt] = useState<number>();
  const [periodOnly, setPeriodOnly] = useState(false);
  const [allTools, setAllTools] = useState(false);
  const { periods, hourly, totals, partial } = activity;
  const workspaceUsage = useMemo(() => GROUPS[mode].includes('workspaces') ? groupWorkspaceUsage(periods, rows.byWorkspace) : undefined,
    [mode, periods, rows.byWorkspace]);
  const locale = i18n.resolvedLanguage || i18n.language;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const deltaPercent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const deltaPoints = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const tickDate = usagePeriodFormatter(hourly, locale);
  const fullDate = usagePeriodFormatter(hourly, locale, true);
  const metricLabel = t(`stats.activity.metric.${mode}`);
  const trendMode = mode === 'workspaces' ? workspaceMetric : mode;
  const tokensMode = mode === 'tokens';
  const dailyGrouped = !hourly && !tokensMode && mode !== 'workspaces';
  const trendMetricLabel = t(`stats.activity.metric.${trendMode}`);
  const chartTitle = t(`stats.activity.${hourly ? 'hourly' : 'daily'}.${mode}`);
  const timeLabel = t(hourly ? 'stats.dashboard.hours' : 'stats.dashboard.periods');
  const groupLabel = (key: Group) => key === 'periods' ? timeLabel : t(`stats.activity.group.${key}`);
  const format = (value: number | null, as = mode) => value == null ? '—'
    : as === 'cache' ? percent.format(value) : as === 'duration' ? duration(value) : count(value);
  const rangeValue = (key: ActivityMode) => (partial && !rows.byWorkspace.length) || (needsTiming(key) && !hasTiming(activity))
    ? null : metric(totals, key, rows.byWorkspace.length);
  const total = rangeValue(mode);
  const prior = rows.previous;
  const previous = prior ? {
    tokens: prior.tokensTotal, duration: prior.totalMs, turns: prior.turnCount,
    tools: prior.toolCallCount, cache: prior.cacheHitRate, workspaces: prior.workspaceCount,
  }[mode] : undefined;
  const delta = total != null && previous != null && !partial && !prior?.partial
    ? mode === 'cache' ? t('stats.activity.points', { value: deltaPoints.format((total - previous) * 100) })
      : previous > 0 ? deltaPercent.format((total - previous) / previous) : t('stats.activity.zeroBaseline')
    : undefined;
  const aiProviderName = (id: string) => id ? aiProviders?.[id]?.displayName || id : t('stats.dashboard.unattributed');
  const nameForModel = (id: string) => modelName(id, t('stats.unknownModel'));
  const modelNames = new Map(rows.byModel.map((row) => [row.modelId, row.modelName || row.modelId]));
  const trendSeries = (): ActivitySeries[] => {
    if (workspaceUsage && (mode === 'workspaces' || (dailyGrouped && mode === 'turns'))) {
      return Array.from(workspaceUsage.identities, ([id, workspace]) => ({
        id, title: workspace.workspaceName || id, color: workspaceColor(id),
        values: periods.map((period, index) => {
          const entries = workspaceUsage.byPeriod[index].get(id);
          if (period.partial && (!entries || (needsTiming(trendMode) && !hasTiming(period)))) return null;
          return entries ? workspaceValue(entries, trendMode) : 0;
        }),
      })).sort((a, b) => a.title.localeCompare(b.title, locale));
    }
    if (dailyGrouped && (mode === 'duration' || mode === 'cache')) {
      return modelSeries(periods, mode, (id) => nameForModel(modelNames.get(id) ?? id));
    }
    if (dailyGrouped && mode === 'tools') return toolSeries(periods, rows.byTool);

    const total = { id: 'total', title: t('stats.chart.totalLabel'), color: 'var(--accent)', values: periods.map((period) => periodValue(period, mode)) };
    if (!tokensMode) return [total];
    const byAIProvider = tokenTrend === 'aiProviders';
    const ids = byAIProvider ? Object.keys(activity.aiProviderTokens).sort() : periodModelIds(periods);
    return [total, ...ids.map((id, index) => ({
      id: `${byAIProvider ? 'aiProvider' : 'model'}:${id}`, title: byAIProvider ? aiProviderName(id) : nameForModel(id),
      color: COLORS[index % COLORS.length],
      values: periods.map((period) => {
        if (period.partial && !period.workspaces?.length) return null;
        if (byAIProvider) return period.aiProviderTokens?.[id] ?? 0;
        return period.models?.[id]?.tokens.total ?? 0;
      }),
    }))];
  };
  const series = trendSeries().filter((entry) => entry.values.some((value) => value != null));
  const visible = series.filter((entry) => !hidden.has(entry.id));
  const selectedIndex = periods.findIndex((period) => period.startAt === startAt);
  const chartIndex = selectedIndex < 0 && tokensMode ? periods.length - 1 : selectedIndex;
  const selected = periods[selectedIndex];
  const detailPeriod = periodOnly ? selected : undefined;
  const detailScope = detailPeriod ?? activity;
  const scopeValue = (key: ActivityMode) => detailPeriod ? periodValue(detailPeriod, key) : rangeValue(key);
  const toggleSeries = (id: string) => setHidden((old) => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id);
    else if (visible.length > 1) next.add(id);
    return next;
  });

  const workspaceMeasure = (entries: Workspace[], key: ActivityMode) => needsTiming(key) && !hasTiming(detailScope)
    ? null : workspaceValue(entries, key);
  const workspaceRow = (workspace: WorkspaceIdentity, entries: Workspace[]): DetailRow => ({
    id: JSON.stringify([workspace.workspaceId, workspace.workspaceName]), title: workspace.workspaceName || workspace.workspaceId,
    value: workspaceMeasure(entries, trendMode),
    workspace, workspaceEntries: entries,
  });
  const toolRow = (tool: Tool): DetailRow => ({
    id: tool.toolKey, title: tool.toolKey, value: hasTiming(detailScope) ? tool.count : null,
    toolMs: hasTiming(detailScope) ? tool.totalMs : undefined,
  });
  const modelRow = (id: string, values: Totals, title = id): DetailRow => ({
    id, title: nameForModel(title), value: needsTiming(mode) && !hasTiming(detailScope) ? null : metric(values, mode),
    totals: values,
  });
  const rowsForGroup = (): DetailRow[] => {
    switch (group) {
      case 'tools':
        return (detailPeriod ? detailPeriod.tools ?? [] : rows.byTool).map(toolRow);
      case 'workspaces':
        if (detailPeriod && workspaceUsage) {
          return Array.from(workspaceUsage.byPeriod[selectedIndex], ([id, entries]) => workspaceRow(workspaceUsage.identities.get(id)!, entries));
        }
        return rows.byWorkspace.map((workspace) => workspaceRow(workspace, [workspace]));
      case 'models': {
        if (!detailPeriod) return rows.byModel.map((row) => modelRow(row.modelId, row, row.modelName || row.modelId));
        return Object.entries(detailPeriod.models ?? {}).map(([id, values]) => modelRow(id, values, modelNames.get(id)));
      }
      case 'periods':
        return periods.filter((period) => period.workspaces?.length || period.partial).reverse().map((period) => ({
          id: period.startAt, title: fullDate(period), value: periodValue(period, mode),
        }));
    }
  };
  const details = rowsForGroup();
  if (group !== 'periods') details.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.title.localeCompare(b.title, locale));
  const cap = group === 'tools' && !allTools ? 8 : details.length;
  const showShare = mode !== 'cache' && mode !== 'workspaces';
  const workspaceColumns: WorkspaceColumn[] = mode === 'workspaces' ? [...WORKSPACE_METRICS.filter((key) => key !== workspaceMetric), 'duration'] : [];
  const detailTotal = scopeValue(trendMode);
  const share = (value: number | null, sum: number | null) => sum != null && sum > 0 && value != null ? percent.format(value / sum) : '—';
  const selectedDate = selected && fullDate(selected);
  const detailTitle = t(mode === 'workspaces' ? 'stats.activity.workspaceTotals' : 'stats.dashboard.details');

  if (!rows.byWorkspace.length && !partial) return <div className="stats-empty">
    <div className="stats-empty-title">{t('stats.noDataInRange')}</div>
    <div className="stats-empty-hint">{t('stats.emptyHint')}</div>
  </div>;

  return <div className="usage-dashboard">
    {partial && <p className="usage-muted usage-note">{t('stats.activity.partial')}</p>}
    <div className={`usage-overview${tokensMode ? '' : ' usage-activity-overview'}`}>
      <section className="usage-headline" aria-label={metricLabel}>
        <div className="usage-big-number">{format(total)}</div>
        <div className="usage-muted usage-headline-meta">
          <span>{metricLabel}</span>
          {mode === 'tokens' && !!activity.sessions && <span>{t('stats.dashboard.sessions', { count: activity.sessions })}</span>}
        </div>
        {delta && <p className="usage-muted usage-note">{t(hourly ? 'stats.activity.previousHours' : 'stats.activity.previousPeriod', { change: delta })}</p>}
        {mode === 'cache' && <details className="usage-metric-definition">
          <summary>{t('stats.activity.calculation')}</summary>
          <p className="usage-muted usage-note">{t('stats.tokens.cacheHitRateHint')}</p>
        </details>}
        {mode === 'tokens' && <ul className="usage-ai-providers">
          {Object.entries(activity.aiProviderTokens).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]).map(([id, value]) => (
            <li key={id} className="usage-ai-provider-row">
              <span className="usage-ai-provider-name"><UsageAIProviderIcon icon={showIcons ? aiProviders?.[id]?.iconUrl : undefined} />{aiProviderName(id)}</span>
              <strong>{count(value)} <small className="usage-muted">{share(value, total)}</small></strong>
            </li>
          ))}
        </ul>}
      </section>
      <section className="usage-chart">
        <div className="usage-details-head">
          <h2>{chartTitle}</h2>
          {mode === 'tokens' && <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.activity.series')}>
            {(['aiProviders', 'models'] as const).map((key) => <button key={key} type="button"
              className={`stats-segmented-btn ${tokenTrend === key ? 'active' : ''}`} aria-pressed={tokenTrend === key}
              onClick={() => { setTokenTrend(key); setHidden(new Set()); }}>{t(`stats.activity.group.${key}`)}</button>)}
          </div>}
          {mode === 'workspaces' && <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.metric.selectorLabel')}>
            {WORKSPACE_METRICS.map((key) => <button key={key} type="button"
              className={`stats-segmented-btn ${workspaceMetric === key ? 'active' : ''}`} aria-pressed={workspaceMetric === key}
              onClick={() => onWorkspaceMetricChange(key)}>{t(`stats.activity.metric.${key}`)}</button>)}
          </div>}
        </div>
        {series.length > 0 ? <UsageTrendChart
          label={hourly ? t('stats.activity.hourChartLabel') : t('stats.trend.chartAriaLabel')}
          periods={periods.map((period) => ({
            key: period.startAt, label: tickDate(period),
            ariaLabel: t('stats.trend.periodValueAriaLabel', {
              date: fullDate(period), metric: trendMetricLabel, value: format(periodValue(period, trendMode), trendMode),
            }),
          }))}
          series={visible.length ? visible : series}
          selectedIndex={chartIndex >= 0 ? chartIndex : undefined}
          allowNoSelection={!tokensMode}
          onSelect={(next) => setStartAt(periods[next].startAt)}
          formatAxis={(value) => format(value, trendMode)}
          axisWidth={mode === 'duration' ? 68 : undefined}
          minimumStep={mode === 'duration' ? 1000 : undefined}
          axisMaximum={mode === 'cache' ? 1 : undefined}
          showArea={!dailyGrouped}
        /> : <p className="usage-chart-empty usage-muted">{t(mode === 'cache' ? 'stats.tokens.cacheUnavailable'
          : mode === 'tools' ? 'stats.tools.noToolsInRange' : 'stats.noDataInRange')}</p>}
        {series.length > 0 && (series.length > 1 || dailyGrouped || mode === 'workspaces') && <div className="stats-trend-legend">
          {series.map(({ id, title, color, values }) => {
            const shown = !hidden.has(id) || visible.length === 0;
            const value = dailyGrouped && shown && selectedIndex >= 0 ? format(values[selectedIndex], trendMode) : undefined;
            return <button key={id} type="button" className={`stats-trend-legend-item${shown ? '' : ' muted'}`}
              aria-label={title} aria-description={value} aria-pressed={shown} onClick={() => toggleSeries(id)}>
              <span className="usage-dot" aria-hidden="true" style={{ backgroundColor: color }} /><span>{title}</span>
              {value !== undefined && <b>{value}</b>}
            </button>;
          })}
        </div>}
        {!tokensMode && selected && <div className="usage-chart-caption">
          <strong>{selectedDate}</strong>
          <span>{trendMetricLabel} <b>{format(periodValue(selected, trendMode), trendMode)}</b></span>
        </div>}
      </section>
    </div>
    {mode === 'tokens' && <section className="usage-section"><TokenComposition totals={totals} /></section>}
    <section className={`usage-section${tokensMode ? '' : ' usage-activity-details'}`}>
      <div className="usage-details-head">
        <h2>{detailTitle}</h2>
        {GROUPS[mode].length > 1 && <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.dashboard.details')}>
          {GROUPS[mode].map((key) => <button key={key} type="button"
            className={`stats-segmented-btn ${group === key ? 'active' : ''}`} aria-pressed={group === key}
            onClick={() => setGroup(key)}>{groupLabel(key)}</button>)}
        </div>}
      </div>
      {!tokensMode && <div className="usage-detail-scope">
        <span aria-live="polite">{detailPeriod ? selectedDate : t('stats.activity.entireRange')}</span>
        {selected && <button type="button" onClick={() => setPeriodOnly(!detailPeriod)}>
          {t(detailPeriod ? 'stats.activity.backToRange' : hourly ? 'stats.activity.onlyHour' : 'stats.activity.onlyDay')}
        </button>}
      </div>}
      {details.length ? <div className="usage-detail-scroll"><table className="usage-details">
        <thead><tr>
          <th scope="col">{groupLabel(group)}</th>
          <th scope="col" aria-sort={mode === 'workspaces' ? 'descending' : undefined}>{trendMetricLabel}</th>
          {showShare && <th scope="col">{t('stats.dashboard.share')}</th>}
          {mode === 'tools' && <th scope="col">{t('stats.activity.toolDuration')}</th>}
          {mode === 'cache' && ['cachedRead', 'cachedWrite', 'input'].map((key) => <th key={key} scope="col">{t(`stats.tokens.${key}`)}</th>)}
          {workspaceColumns.map((key) => <th key={key} scope="col">{t(`stats.activity.metric.${key}`)}</th>)}
        </tr></thead>
        <tbody>{details.slice(0, cap).map((row) => <tr key={row.id}>
          <th scope="row"><span className={row.workspace ? 'usage-detail-label' : undefined}>
            {mode === 'workspaces' && row.workspace && <span className="usage-dot" aria-hidden="true"
              style={{ backgroundColor: workspaceColor(row.workspace.workspaceId) }} />}
            {row.workspace?.workspaceId && !row.workspace.deleted && onOpenWorkspace
              ? <button type="button" className="usage-workspace-link" aria-current={row.workspace.workspaceId === currentWorkspaceId || undefined}
                onClick={() => onOpenWorkspace(row.workspace!.workspaceId)}>{row.title}</button> : row.title}
            {row.workspace?.deleted && <small className="usage-muted"> {t('stats.table.deletedSuffix')}</small>}
          </span></th>
          <td className={mode === 'workspaces' ? 'usage-primary-metric' : undefined}>{format(row.value, trendMode)}</td>
          {showShare && <td>{share(row.value, detailTotal)}</td>}
          {mode === 'tools' && <td>{format(row.toolMs ?? null, 'duration')}</td>}
          {mode === 'cache' && <>
            <td>{count(row.totals?.tokens.cachedRead ?? 0)}</td><td>{count(row.totals?.tokens.cachedWrite ?? 0)}</td>
            <td>{count(providerInput(row.totals!.tokens))}</td>
          </>}
          {workspaceColumns.map((key) => <td key={key}>
            {format(workspaceMeasure(row.workspaceEntries ?? [], key), key)}
          </td>)}
        </tr>)}</tbody>
        {mode === 'workspaces' && <tfoot><tr>
          <th scope="row">{t('stats.chart.totalLabel')}</th>
          <td>{format(detailTotal, trendMode)}</td>
          {workspaceColumns.map((key) => <td key={key}>{format(scopeValue(key), key)}</td>)}
        </tr></tfoot>}
      </table></div> : <p className="usage-muted usage-note">{t(mode === 'tools' ? 'stats.tools.noToolsInRange' : 'stats.noDataInRange')}</p>}
      {group === 'tools' && details.length > 8 && <button type="button" className="usage-show-all" aria-expanded={allTools}
        onClick={() => setAllTools((expanded) => !expanded)}>{t(allTools ? 'stats.activity.showLess' : 'stats.activity.showAll', { count: details.length })}</button>}
    </section>
  </div>;
}
