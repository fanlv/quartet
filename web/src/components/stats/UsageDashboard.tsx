import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { formatStatsCount } from '../../utils/statsFormat';
import { UsageTrendChart } from './UsageTrendChart';

export type DashboardMetric = 'cost' | 'tokens';
type Category = 'input' | 'cacheRead' | 'cacheWrite' | 'output';

type Breakdown = Record<Category, number>;

interface UsageTotals {
  tokens: number;
  sessions?: number;
  breakdown?: Breakdown;
  cost?: Breakdown & { total: number; cacheSavings?: number; pricedTokens: number };
}

interface UsageModel extends UsageTotals {
  agentId: string;
  modelId: string;
}

interface UsagePeriod extends UsageTotals {
  date: string;
  startAt: number;
  agents?: Record<string, UsageTotals>;
}

export interface UsageDashboard {
  hourly: boolean;
  totals: UsageTotals;
  agents: Record<string, UsageTotals>;
  models: UsageModel[];
  periods: UsagePeriod[];
  pricingError?: string;
}

export interface UsageAgent {
  displayName: string;
  iconUrl?: string;
}

const EMPTY: UsageTotals = { tokens: 0 };
const COLORS = ['var(--fg)', 'var(--chart-blue)', 'var(--accent-deep)', 'var(--chart-violet)', 'var(--chart-orange)', 'var(--chart-rose)'];
const CATEGORIES: Category[] = ['input', 'cacheRead', 'cacheWrite', 'output'];
const CATEGORY_COLORS = ['var(--muted)', 'var(--chart-blue)', 'var(--chart-violet)', 'var(--fg)'];

function amount(totals: UsageTotals | undefined, metric: DashboardMetric) {
  return metric === 'cost' ? totals?.cost?.total : totals?.tokens;
}

function trendAmount(totals: UsageTotals | undefined, metric: DashboardMetric) {
  return totals && (totals.tokens > 0 || totals.sessions) ? amount(totals, metric) : 0;
}

function periodFormatter(hourly: boolean, locale: string, full = false) {
  if (hourly) {
    const formatter = new Intl.DateTimeFormat(locale, {
      ...(full ? { month: 'short', day: 'numeric' } as const : {}), hour: '2-digit', minute: '2-digit',
    });
    return (period: UsagePeriod) => formatter.format(period.startAt);
  }
  const formatter = new Intl.DateTimeFormat(locale, {
    ...(full ? { year: 'numeric' } as const : {}),
    month: 'short', day: 'numeric', timeZone: 'UTC',
  });
  return (period: UsagePeriod) => formatter.format(new Date(`${period.date}T12:00:00Z`));
}

interface AgentSeries {
  id: string;
  title: string;
  icon?: string;
  color: string;
  totals: UsageTotals;
}

export function UsageDashboardPanel({ dashboard, metric, agentId, agents, agentError, showIcons }: {
  dashboard: UsageDashboard;
  metric: DashboardMetric;
  agentId: string;
  agents?: Record<string, UsageAgent>;
  agentError?: string;
  showIcons: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [group, setGroup] = useState<'models' | 'periods'>('models');
  const locale = i18n.resolvedLanguage || i18n.language;
  const fullDate = periodFormatter(dashboard.hourly, locale, true);
  const totals = agentId ? dashboard.agents[agentId] ?? EMPTY : dashboard.totals;
  const total = amount(totals, metric);
  const fmtMoney = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'code' });
  const fmtPercent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const money = (value: number) => value > 0 && value < 0.01 ? `< ${fmtMoney.format(0.01)}` : fmtMoney.format(value);
  const format = (value?: number) => {
    if (value === undefined) return metric === 'cost' ? t('stats.dashboard.unpricedLabel') : '—';
    return metric === 'cost' ? money(value) : formatStatsCount(value);
  };
  const share = (value?: number) => value === undefined || !total ? undefined : Math.min(1, value / total);
  const agentName = (id: string) => id ? agents?.[id]?.displayName || id : t('stats.dashboard.unattributed');
  const series: AgentSeries[] = Object.entries(dashboard.agents)
    .sort(([aid, a], [bid, b]) => b.tokens - a.tokens || aid.localeCompare(bid))
    .map(([id, values], index) => ({
      id, title: agentName(id), totals: values, color: id ? COLORS[index % COLORS.length] : 'var(--muted)',
      icon: showIcons ? agents?.[id]?.iconUrl : undefined,
    }))
    .filter((entry) => !agentId || entry.id === agentId)
    .sort((a, b) => (amount(b.totals, metric) ?? -1) - (amount(a.totals, metric) ?? -1));
  const seriesByID = new Map(series.map((entry) => [entry.id, entry]));
  const rows = group === 'models'
    ? dashboard.models.filter((row) => !agentId || row.agentId === agentId)
      .sort((a, b) => (amount(b, metric) ?? -1) - (amount(a, metric) ?? -1) || b.tokens - a.tokens)
      .map((row) => ({
        key: JSON.stringify([row.agentId, row.modelId]), label: row.modelId || t('stats.unknownModel'),
        agent: seriesByID.get(row.agentId), totals: row,
      }))
    : dashboard.periods.slice().reverse().flatMap((period) => {
      const values = agentId ? period.agents?.[agentId] : period;
      return values && (values.tokens > 0 || values.sessions) ? [{
        key: String(period.startAt), label: fullDate(period), agent: undefined, totals: values,
      }] : [];
    });

  const headline = metric === 'cost'
    ? t('stats.dashboard.costEstimate')
    : t('stats.dashboard.processed');
  const chartTitle = t(`stats.dashboard.${dashboard.hourly ? 'hourly' : 'daily'}${metric === 'cost' ? 'Cost' : 'Tokens'}`);
  const breakdown = metric === 'cost' ? totals.cost : totals.breakdown;
  const categories: { key: Category | 'uncategorized'; value: number; color: string }[] = CATEGORIES.flatMap((key, index) =>
    breakdown && breakdown[key] > 0 ? [{ key, value: breakdown[key], color: CATEGORY_COLORS[index] }] : [],
  );
  if (metric === 'cost' && totals.cost) {
    const uncategorized = totals.cost.total - categories.reduce((sum, category) => sum + category.value, 0);
    if (uncategorized > 1e-8) categories.push({ key: 'uncategorized', value: uncategorized, color: 'var(--chart-graphite)' });
  }
  const categoryTotal = categories.reduce((sum, category) => sum + category.value, 0);
  const missingPrice = totals.tokens - (totals.cost?.pricedTokens ?? 0);

  return (
    <div className="usage-dashboard">
      {agentError && <p className="stats-status stats-error" role="alert">{agentError}</p>}
      {metric === 'cost' && dashboard.pricingError && (
        <details className="usage-pricing-error">
          <summary>{t('stats.dashboard.pricingError')}</summary>
          <div className="stats-error">{dashboard.pricingError}</div>
        </details>
      )}
      {series.length === 0 ? (
        <div className="stats-empty">
          <div className="stats-empty-title">{t('stats.noDataInRange')}</div>
          <div className="stats-empty-hint">{t('stats.emptyHint')}</div>
        </div>
      ) : <>
        <div className="usage-overview">
          <section className="usage-headline" aria-label={headline}>
            <div className="usage-big-number">{format(total)}</div>
            <div className="usage-muted usage-headline-meta">
              {totals.sessions ? <span>{t('stats.dashboard.sessions', { count: totals.sessions })}</span> : null}
              <span title={metric === 'cost' ? t('stats.dashboard.estimateHint') : undefined}>{headline}</span>
            </div>
            {metric === 'cost' && missingPrice > 0 && (
              <p className="usage-muted usage-coverage">
                {t('stats.dashboard.unpriced', { value: formatStatsCount(missingPrice) })}
              </p>
            )}
            <ul className="usage-agents">
              {series.map((agent) => {
                const value = amount(agent.totals, metric);
                const ratio = share(value);
                return (
                  <li key={agent.id}>
                    <div className="usage-agent-row">
                      <div className="usage-agent-name">
                        <span className="usage-dot" style={{ backgroundColor: agent.color }} />
                        <UsageAgentIcon icon={agent.icon} />
                        <span>{agent.title}</span>
                      </div>
                      <strong>{format(value)}</strong>
                    </div>
                    <div className="usage-agent-meta usage-muted">
                      {agent.totals.sessions ? <span>{t('stats.dashboard.sessions', { count: agent.totals.sessions })}</span> : null}
                      {ratio !== undefined && <span>{t('stats.dashboard.shareValue', { value: fmtPercent.format(ratio) })}</span>}
                      {metric === 'cost' && <span>{formatStatsCount(agent.totals.tokens)} Token</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
          <UsageChart key={`${agentId}:${dashboard.hourly}`} periods={dashboard.periods} series={series}
            metric={metric} title={chartTitle} hourly={dashboard.hourly} locale={locale} format={format} />
        </div>
        <section className="usage-section">
          <h2>{t('stats.chart.totalLabel')}</h2>
          <dl className="usage-totals">
            <div><dt>{t('stats.dashboard.processed')}</dt><dd>{formatStatsCount(totals.tokens)}</dd></div>
            {totals.breakdown && <>
              <div><dt>{t('stats.dashboard.cacheRead')}</dt><dd>{formatStatsCount(totals.breakdown.cacheRead)}</dd></div>
              <div><dt>{t('stats.dashboard.input')}</dt><dd>{formatStatsCount(totals.breakdown.input)}</dd></div>
              {totals.breakdown.cacheWrite > 0 && <div><dt>{t('stats.dashboard.cacheWrite')}</dt><dd>{formatStatsCount(totals.breakdown.cacheWrite)}</dd></div>}
              <div><dt>{t('stats.dashboard.output')}</dt><dd>{formatStatsCount(totals.breakdown.output)}</dd></div>
            </>}
            {totals.cost?.cacheSavings !== undefined && <div><dt>{t('stats.dashboard.cacheSavings')}</dt><dd>{money(totals.cost.cacheSavings)}</dd></div>}
          </dl>
        </section>
        {categories.length > 0 && (
          <section className="usage-section usage-categories">
            <h2>{t(metric === 'cost' ? 'stats.dashboard.costByType' : 'stats.dashboard.tokensByType')}</h2>
            <div className="usage-stack" aria-hidden="true">
              {categories.map(({ key, value, color }) => (
                <span key={key} style={{ flexGrow: value / categoryTotal, backgroundColor: color }} />
              ))}
            </div>
            <ul className="usage-category-labels">
              {categories.map(({ key, value, color }) => (
                <li key={key}><span className="usage-dot" style={{ backgroundColor: color }} />
                  <span className="usage-muted">{t(`stats.dashboard.${key}`)}</span> {format(value)}</li>
              ))}
            </ul>
          </section>
        )}
        <section className="usage-section">
          <div className="usage-details-head">
            <h2>{t('stats.dashboard.details')}</h2>
            <div className="stats-segmented usage-segmented" role="group" aria-label={t('stats.dashboard.details')}>
              {(['models', 'periods'] as const).map((item) => (
                <button key={item} type="button" className={`stats-segmented-btn ${group === item ? 'active' : ''}`}
                  aria-pressed={group === item} onClick={() => setGroup(item)}>
                  {t(item === 'periods' && dashboard.hourly ? 'stats.dashboard.hours' : `stats.dashboard.${item}`)}
                </button>
              ))}
            </div>
          </div>
          <table className="usage-details">
            <thead><tr>
              <th scope="col">{t(group === 'models' ? 'stats.dashboard.models' : dashboard.hourly ? 'stats.dashboard.hours' : 'stats.dashboard.periods')}</th>
              {metric === 'cost' && <th scope="col">{t('stats.dashboard.cost')}</th>}
              <th scope="col">{t('stats.dashboard.share')}</th>
              <th scope="col">Token</th>
            </tr></thead>
            <tbody>
              {rows.map((row) => {
                const value = amount(row.totals, metric);
                const ratio = share(value);
                return (
                  <tr key={row.key}>
                    <th scope="row">
                      <div className="usage-detail-label">
                        <UsageAgentIcon icon={row.agent?.icon} /> <span>{row.label}</span>
                      </div>
                      {group === 'models' && row.agent && <small className="usage-muted">{row.agent.title}</small>}
                      {ratio !== undefined && ratio > 0 && <span className="usage-share-track" aria-hidden="true"
                        style={{ '--usage-share': ratio, color: row.agent?.color } as CSSProperties} />}
                    </th>
                    {metric === 'cost' && <td>{format(value)}</td>}
                    <td>{ratio === undefined ? '—' : fmtPercent.format(ratio)}</td>
                    <td title={String(row.totals.tokens)}>{formatStatsCount(row.totals.tokens)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      </>}
    </div>
  );
}

function UsageAgentIcon({ icon }: { icon?: string }) {
  const [failedIcon, setFailedIcon] = useState('');
  return icon?.startsWith('/api/v1/icon?') && icon !== failedIcon
    ? <img className="usage-agent-icon" src={icon} alt="" onError={() => setFailedIcon(icon)} />
    : null;
}

function UsageChart({ periods, series, metric, title, hourly, locale, format }: {
  periods: UsagePeriod[];
  series: AgentSeries[];
  metric: DashboardMetric;
  title: string;
  hourly: boolean;
  locale: string;
  format: (value?: number) => string;
}) {
  const { t } = useTranslation();
  const [chosen, setChosen] = useState<number>();
  const visible = series.filter((entry) => amount(entry.totals, metric) !== undefined);
  const tickDate = periodFormatter(hourly, locale);
  const fullDate = periodFormatter(hourly, locale, true);
  const chosenIndex = periods.findIndex((period) => period.startAt === chosen);
  const selected = periods[chosenIndex];

  return (
    <section className="usage-chart">
      <h2>{title}</h2>
      {visible.length === 0 || periods.length === 0 ? (
        <p className="usage-chart-empty usage-muted">{t('stats.dashboard.noPricedUsage')}</p>
      ) : (
        <UsageTrendChart
          label={title}
          periods={periods.map((period) => {
            const totals = series.length === 1 ? period.agents?.[series[0].id] : period;
            return {
              key: period.startAt,
              label: tickDate(period),
              ariaLabel: t('stats.trend.dayAriaLabel', {
                date: fullDate(period),
                metric: t(`stats.dashboard.${metric}`),
                value: format(trendAmount(totals, metric)),
              }),
            };
          })}
          series={visible.map(({ id, color }) => ({
            id, color, values: periods.map((period) => trendAmount(period.agents?.[id], metric) ?? null),
          }))}
          selectedIndex={selected ? chosenIndex : undefined}
          onSelect={(index) => setChosen(periods[index].startAt)}
          formatAxis={(value) => value === 0 ? '0' : format(value)}
          axisWidth={metric === 'cost' ? 80 : undefined}
          minimumStep={metric === 'cost' ? 0.01 : undefined}
        />
      )}
      {selected && (
        <div className="usage-chart-caption" aria-live="polite">
          <strong>{fullDate(selected)}</strong>
          {series.map((entry) => <span key={entry.id}>{entry.title} <b>{format(trendAmount(selected.agents?.[entry.id], metric))}</b></span>)}
        </div>
      )}
    </section>
  );
}
