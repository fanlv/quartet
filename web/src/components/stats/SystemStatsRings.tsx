import { useTranslation } from 'react-i18next';
import { useSystemStats } from '../../hooks/useSystemStats';
import type { SystemCapacityStats } from '../../types/systemStats';
import { formatCompactCapacity } from '../../utils/bytes';
import { UsageErrorTip, UsageRing } from '../UsageRing';
import './SystemStatsRings.css';

export function SystemStatsRings({ showPercentages = false }: { showPercentages?: boolean }) {
  const { t, i18n } = useTranslation();
  const { data, errors, loading } = useSystemStats();
  const locale = i18n.resolvedLanguage || i18n.language;
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const capacity = (value: SystemCapacityStats | null | undefined) => value
    ? formatCompactCapacity(value.usedBytes, value.totalBytes, locale)
    : undefined;
  const unavailable = t(loading && !data ? 'stats.system.loading' : 'stats.system.unavailable');
  const dataDiskCapacity = capacity(data?.dataDisk);

  const metrics = [
    {
      id: 'cpu',
      label: t('stats.system.cpu'),
      usage: data?.cpu?.usagePercent,
      detail: data?.cpu && t('stats.system.cores', { count: data.cpu.logicalCores }),
      icon: <>
        <rect x="5" y="5" width="14" height="14" rx="2" />
        <rect x="9" y="9" width="6" height="6" />
        <path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3" />
      </>,
    },
    {
      id: 'memory',
      label: t('stats.system.memory'),
      usage: data?.memory?.usagePercent,
      detail: capacity(data?.memory),
      icon: <>
        <rect x="2" y="6" width="20" height="10" rx="2" />
        <path d="M7 10v2m5-2v2m5-2v2M6 16v3m4-3v3m4-3v3m4-3v3" />
      </>,
    },
    {
      id: 'disk',
      label: t('stats.system.disk'),
      usage: data?.disk?.usagePercent,
      detail: capacity(data?.disk),
      icon: <>
        <path d="M2 13l3-7h14l3 7" />
        <rect x="2" y="13" width="20" height="6" rx="2" />
        <path d="M6 16h.1M10 16h.1m4 0h4" />
      </>,
    },
  ];

  return (
    <div className={`system-stats-rings${showPercentages ? ' show-percentages' : ''}`} role="group" aria-label={t('stats.system.title')} aria-busy={loading && !data}>
      {metrics.map(({ id, label, usage, detail, icon }) => {
        const displayedPercent = usage == null ? undefined : percent.format(usage / 100);
        const status = displayedPercent ?? unavailable;
        const used = usage ?? 0;
        return (
          <UsageRing
            key={id}
            icon={icon}
            percent={usage}
            caption={showPercentages ? displayedPercent ?? '—' : undefined}
            tone={used >= 90 ? 'pct-hi' : used >= 75 ? 'pct-mid' : 'pct-lo'}
            ariaLabel={[label, status, detail].filter(Boolean).join(' · ')}
            title={<>
              <span className="usage-tip-line usage-tip-head">{label} · {status}</span>
              {detail && <span className="usage-tip-line">{detail}</span>}
              {id === 'disk' && dataDiskCapacity && <>
                <span className="usage-tip-line usage-tip-head system-stats-data-tip">{t('stats.system.dataDisk')}</span>
                <span className="usage-tip-line">{dataDiskCapacity}</span>
              </>}
            </>}
          />
        );
      })}
      {errors.length > 0 && <UsageErrorTip message={errors.join('\n\n')} label={t('stats.system.fetchError')} />}
    </div>
  );
}
