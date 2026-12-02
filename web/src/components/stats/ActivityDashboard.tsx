import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatStatsCount as count, formatStatsDuration as duration, usagePeriodFormatter } from '../../utils/statsFormat';
import { UsageAgentIcon, type UsageAgent } from './UsageDashboard';
import { UsageTrendChart } from './UsageTrendChart';

export type ActivityMode = 'tokens' | 'duration' | 'turns' | 'tools' | 'cache' | 'workspaces';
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
  agentTokens?: Record<string, number>;
  workspaces?: Workspace[];
  tools?: Tool[];
  partial?: boolean;
  detailedTurns: number;
}

export interface Activity {
  hourly: boolean;
  totals: Totals;
  periods: ActivityPeriod[];
  agentTokens: Record<string, number>;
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
const GROUPS: Record<ActivityMode, Group[]> = {
  tokens: ['models', 'periods'],
  duration: ['models', 'workspaces', 'periods'],
  turns: ['models', 'workspaces', 'periods'],
  tools: ['tools', 'periods'],
  cache: ['models', 'periods'],
  workspaces: ['workspaces', 'periods'],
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

function modelName(id: string, unknown: string) {
  return !id || id === '(unknown model)' || id === '__unknown_model__' ? unknown : id;
}

const TOKEN_FIELDS = ['input', 'output', 'cachedRead', 'cachedWrite', 'reasoning', 'imageEstimate'] as const;

function TokenComposition({ totals, selected = false }: { totals: Totals; selected?: boolean }) {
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
    <h3>{t(selected ? 'stats.activity.periodSource' : 'stats.tokens.sourceTitle')}</h3>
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
  workspace?: Workspace;
}

export function ActivityDashboard({ activity, rows, mode, agents, showIcons, currentWorkspaceId, onOpenWorkspace }: {
  activity: Activity;
  rows: ActivityRows;
  mode: ActivityMode;
  agents?: Record<string, UsageAgent>;
  showIcons: boolean;
  currentWorkspaceId?: string;
  onOpenWorkspace?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [group, setGroup] = useState<Group>(GROUPS[mode][0]);
  const [tokenTrend, setTokenTrend] = useState<'agents' | 'models'>('agents');
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [startAt, setStartAt] = useState<number>();
  const [allTools, setAllTools] = useState(false);
  const { periods, hourly, totals, partial } = activity;
  const locale = i18n.resolvedLanguage || i18n.language;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const deltaPercent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const deltaPoints = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const tickDate = usagePeriodFormatter(hourly, locale);
  const fullDate = usagePeriodFormatter(hourly, locale, true);
  const metricLabel = t(`stats.activity.metric.${mode}`);
  const chartTitle = t(`stats.activity.${hourly ? 'hourly' : 'daily'}.${mode}`);
  const timeLabel = t(hourly ? 'stats.dashboard.hours' : 'stats.dashboard.periods');
  const groupLabel = (key: Group) => key === 'periods' ? timeLabel : t(`stats.activity.group.${key}`);
  const format = (value: number | null, as = mode) => value == null ? '—'
    : as === 'cache' ? percent.format(value) : as === 'duration' ? duration(value) : count(value);
  const hasTiming = (value: { partial?: boolean; detailedTurns: number }) => !value.partial || value.detailedTurns > 0;
  const needsTiming = mode === 'duration' || mode === 'tools';
  const total = (partial && !rows.byWorkspace.length) || (needsTiming && !hasTiming(activity))
    ? null : metric(totals, mode, rows.byWorkspace.length);
  const periodValue = (period: ActivityPeriod) => (period.partial && !period.workspaces?.length) || (needsTiming && !hasTiming(period))
    ? null : metric(period.totals, mode, period.workspaces?.length ?? 0);
  const prior = rows.previous;
  const previous = prior ? {
    tokens: prior.tokensTotal, duration: prior.totalMs, turns: prior.turnCount,
    tools: prior.toolCallCount, cache: prior.cacheHitRate, workspaces: prior.workspaceCount,
  }[mode] : undefined;
  const delta = total != null && previous != null && !partial && !prior?.partial
    ? mode === 'cache' ? t('stats.activity.points', { value: deltaPoints.format((total - previous) * 100) })
      : previous > 0 ? deltaPercent.format((total - previous) / previous) : t('stats.activity.zeroBaseline')
    : undefined;
  const agentName = (id: string) => id ? agents?.[id]?.displayName || id : t('stats.dashboard.unattributed');
  const nameForModel = (id: string) => modelName(id, t('stats.unknownModel'));
  const byAgent = mode === 'tokens' && tokenTrend === 'agents';
  const modelSeries = mode === 'tokens' || mode === 'duration' || mode === 'turns' || mode === 'cache';
  const subSeries = byAgent ? Object.keys(activity.agentTokens)
    : modelSeries ? [...new Set(periods.flatMap((period) => Object.keys(period.models ?? {})))] : [];
  const series = [
    { id: 'total', title: t('stats.chart.totalLabel'), color: 'var(--accent)', values: periods.map(periodValue) },
    ...subSeries.sort().map((id, index) => ({
      id: `${byAgent ? 'agent' : 'model'}:${id}`, title: byAgent ? agentName(id) : nameForModel(id),
      color: COLORS[index % COLORS.length],
      values: periods.map((period) => {
        if (period.partial && !period.workspaces?.length) return null;
        if (byAgent) return period.agentTokens?.[id] ?? 0;
        if (needsTiming && !hasTiming(period)) return null;
        const row = period.models?.[id];
        return row ? metric(row, mode) : mode === 'cache' ? null : 0;
      }),
    })),
  ].filter((entry) => entry.values.some((value) => value != null));
  const visible = series.filter((entry) => !hidden.has(entry.id));
  const selectedIndex = periods.findIndex((period) => period.startAt === startAt);
  const index = selectedIndex >= 0 ? selectedIndex : periods.length - 1;
  const selected = periods[index];
  const toggleSeries = (id: string) => setHidden((old) => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id);
    else if (visible.length > 1) next.add(id);
    return next;
  });

  const workspaceRow = (workspace: Workspace, timing: boolean): DetailRow => ({
    id: JSON.stringify([workspace.workspaceId, workspace.workspaceName]), title: workspace.workspaceName || workspace.workspaceId,
    value: (needsTiming || mode === 'workspaces') && !timing ? null
      : mode === 'workspaces' ? workspace.totalMs : metric(workspace, mode),
    totals: workspace, workspace,
  });
  const toolRow = (tool: Tool): DetailRow => ({ id: tool.toolKey, title: tool.toolKey, value: tool.count, toolMs: tool.totalMs });
  const sortRows = (items: DetailRow[]) => items.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.title.localeCompare(b.title, locale));
  const details = group === 'periods' ? periods.filter((period) => period.workspaces?.length || period.partial).slice().reverse().map((period): DetailRow => ({
    id: period.startAt, title: fullDate(period), value: periodValue(period), totals: period.totals,
  })) : sortRows(group === 'tools' ? rows.byTool.map(toolRow)
    : group === 'workspaces' ? rows.byWorkspace.map((workspace) => workspaceRow(workspace, hasTiming(activity)))
      : rows.byModel.map((model) => ({
        id: model.modelId, title: nameForModel(model.modelName || model.modelId),
        value: needsTiming && !hasTiming(activity) ? null : metric(model, mode), totals: model,
      })));
  const selectedRows = !selected ? [] : sortRows(
    mode === 'tools' ? (selected.tools ?? []).map(toolRow)
      : mode === 'workspaces' ? (selected.workspaces ?? []).map((workspace) => workspaceRow(workspace, hasTiming(selected)))
        : Object.entries(selected.models ?? {}).map(([id, values]) => ({
          id, title: nameForModel(id), value: needsTiming && !hasTiming(selected) ? null : metric(values, mode),
        })),
  );
  const cap = group === 'tools' && !allTools ? 8 : details.length;
  const showShare = mode !== 'cache' && mode !== 'workspaces';
  const detailMetric = mode === 'workspaces' && group === 'workspaces' ? 'duration' : mode;
  const share = (value: number | null) => total != null && total > 0 && value != null ? percent.format(value / total) : '—';

  if (!rows.byWorkspace.length && !partial) return <div className="stats-empty">
    <div className="stats-empty-title">{t('stats.noDataInRange')}</div>
    <div className="stats-empty-hint">{t('stats.emptyHint')}</div>
  </div>;

  return <div className="usage-dashboard">
    {partial && <p className="usage-muted usage-note">{t('stats.activity.partial')}</p>}
    <div className="usage-overview">
      <section className="usage-headline" aria-label={metricLabel}>
        <div className="usage-big-number">{format(total)}</div>
        <div className="usage-muted usage-headline-meta">
          <span>{metricLabel}</span>
          {mode === 'tokens' && !!activity.sessions && <span>{t('stats.dashboard.sessions', { count: activity.sessions })}</span>}
        </div>
        {delta && <p className="usage-muted usage-note">{t(hourly ? 'stats.activity.previousHours' : 'stats.activity.previousPeriod', { change: delta })}</p>}
        {mode === 'cache' && <p className="usage-muted usage-note">{t('stats.tokens.cacheHitRateHint')}</p>}
        {mode === 'tokens' && <ul className="usage-agents">
          {Object.entries(activity.agentTokens).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]).map(([id, value]) => (
            <li key={id} className="usage-agent-row">
              <span className="usage-agent-name"><UsageAgentIcon icon={showIcons ? agents?.[id]?.iconUrl : undefined} />{agentName(id)}</span>
              <strong>{count(value)} <small className="usage-muted">{share(value)}</small></strong>
            </li>
          ))}
        </ul>}
      </section>
      <section className="usage-chart">
        <div className="usage-details-head">
          <h2>{chartTitle}</h2>
          {mode === 'tokens' && <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.activity.series')}>
            {(['agents', 'models'] as const).map((key) => <button key={key} type="button"
              className={`stats-segmented-btn ${tokenTrend === key ? 'active' : ''}`} aria-pressed={tokenTrend === key}
              onClick={() => { setTokenTrend(key); setHidden(new Set()); }}>{t(`stats.activity.group.${key}`)}</button>)}
          </div>}
        </div>
        {series.length > 0 ? <UsageTrendChart
          label={hourly ? t('stats.activity.hourChartLabel') : t('stats.trend.chartAriaLabel')}
          periods={periods.map((period) => ({
            key: period.startAt, label: tickDate(period),
            ariaLabel: t('stats.trend.dayAriaLabel', { date: fullDate(period), metric: metricLabel, value: format(periodValue(period)) }),
          }))}
          series={visible.length ? visible : series}
          selectedIndex={index}
          onSelect={(next) => setStartAt(periods[next].startAt)}
          formatAxis={(value) => format(value)}
          axisWidth={mode === 'duration' ? 68 : undefined}
          minimumStep={mode === 'duration' ? 1000 : undefined}
          axisMaximum={mode === 'cache' ? 1 : undefined}
        /> : <p className="usage-chart-empty usage-muted">{t(mode === 'cache' ? 'stats.tokens.cacheUnavailable' : 'stats.noDataInRange')}</p>}
        {series.length > 1 && <div className="stats-trend-legend">
          {series.map(({ id, title, color }) => <button key={id} type="button"
            className={`stats-trend-legend-item${hidden.has(id) && visible.length ? ' muted' : ''}`}
            aria-pressed={!hidden.has(id) || visible.length === 0} onClick={() => toggleSeries(id)}>
            <span className="usage-dot" aria-hidden="true" style={{ backgroundColor: color }} /><span>{title}</span>
          </button>)}
        </div>}
        {selected && <section className="usage-period-detail" aria-label={t(
          mode === 'tokens' ? 'stats.tokens.dayPanelAriaLabel' : 'stats.trend.dayDetailAriaLabel',
          { date: mode === 'tokens' && !hourly ? selected.date : fullDate(selected), value: format(periodValue(selected)) },
        )}>
          <div className="usage-chart-caption"><strong>{fullDate(selected)}</strong><span>{metricLabel} <b>{format(periodValue(selected))}</b></span>
            {mode === 'tokens' && <>
              <span>Turn <b>{count(selected.totals.turnCount)}</b></span>
              <span>{t('stats.tokens.cacheHitRate')} <b>{format(cacheRate(selected.totals.tokens), 'cache')}</b></span>
            </>}
          </div>
          {selectedRows.length > 0 && <dl className="usage-period-rows">
            {selectedRows.map((row) => <div key={row.id}>
              <dt>{row.title}</dt><dd>{format(row.value, mode === 'workspaces' ? 'duration' : mode)}</dd>
            </div>)}
          </dl>}
          {mode === 'tokens' && <TokenComposition totals={selected.totals} selected />}
        </section>}
      </section>
    </div>
    {mode === 'tokens' && <section className="usage-section"><TokenComposition totals={totals} /></section>}
    <section className="usage-section">
      <div className="usage-details-head">
        <h2>{t('stats.dashboard.details')}</h2>
        <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.dashboard.details')}>
          {GROUPS[mode].map((key) => <button key={key} type="button"
            className={`stats-segmented-btn ${group === key ? 'active' : ''}`} aria-pressed={group === key}
            onClick={() => setGroup(key)}>{groupLabel(key)}</button>)}
        </div>
      </div>
      {details.length ? <div className="usage-detail-scroll"><table className="usage-details">
        <thead><tr>
          <th scope="col">{groupLabel(group)}</th>
          <th scope="col">{t(`stats.activity.metric.${detailMetric}`)}</th>
          {showShare && <th scope="col">{t('stats.dashboard.share')}</th>}
          {mode === 'tools' && group === 'tools' && <th scope="col">{t('stats.kpi.duration')}</th>}
          {mode === 'cache' && ['cachedRead', 'cachedWrite', 'input'].map((key) => <th key={key} scope="col">{t(`stats.tokens.${key}`)}</th>)}
          {mode === 'workspaces' && ['turns', 'tokens', 'tools'].map((key) => <th key={key} scope="col">{t(`stats.activity.metric.${key}`)}</th>)}
        </tr></thead>
        <tbody>{details.slice(0, cap).map((row) => <tr key={row.id}>
          <th scope="row">
            {row.workspace && !row.workspace.deleted && onOpenWorkspace
              ? <button type="button" className="usage-workspace-link" aria-current={row.workspace.workspaceId === currentWorkspaceId || undefined}
                onClick={() => onOpenWorkspace(row.workspace!.workspaceId)}>{row.title}</button> : row.title}
            {row.workspace?.deleted && <small className="usage-muted"> {t('stats.table.deletedSuffix')}</small>}
          </th>
          <td>{format(row.value, detailMetric)}</td>
          {showShare && <td>{share(row.value)}</td>}
          {mode === 'tools' && group === 'tools' && <td>{duration(row.toolMs ?? 0)}</td>}
          {mode === 'cache' && <>
            <td>{count(row.totals?.tokens.cachedRead ?? 0)}</td><td>{count(row.totals?.tokens.cachedWrite ?? 0)}</td>
            <td>{count(providerInput(row.totals!.tokens))}</td>
          </>}
          {mode === 'workspaces' && <>
            <td>{count(row.totals!.turnCount)}</td><td>{count(row.totals!.tokens.total)}</td><td>{count(row.totals!.toolCallCount)}</td>
          </>}
        </tr>)}</tbody>
      </table></div> : <p className="usage-muted usage-note">{t(mode === 'tools' ? 'stats.tools.noToolsInRange' : 'stats.noDataInRange')}</p>}
      {group === 'tools' && details.length > 8 && <button type="button" className="usage-show-all" aria-expanded={allTools}
        onClick={() => setAllTools((expanded) => !expanded)}>{t(allTools ? 'stats.activity.showLess' : 'stats.activity.showAll', { count: details.length })}</button>}
    </section>
  </div>;
}
