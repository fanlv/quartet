import { useTranslation } from 'react-i18next';
import {
  codexSpendUsed, formatCodexSpendAmount, formatQuotaDate, formatResetAt, formatWindowLabel,
  type CodexSpendLimit, type CodexUsage,
} from '../utils/agentUsage';
import { UsageRing } from './UsageRing';

function percentLabel(percent: number, locale: string | undefined) {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
    .format(Math.max(0, Math.min(100, percent)) / 100);
}

export function CodexUsageRings({ usage, showsPercent = false }: { usage: CodexUsage; showsPercent?: boolean }) {
  const { t, i18n } = useTranslation();

  return <>
    {[usage.primary_window, usage.secondary_window].map((window, index) => {
      if (!window) return null;
      const label = formatWindowLabel(window.limit_window_seconds);
      const title = window.limit_window_seconds > 0 ? label : t('settings.codexAccounts.window');
      const used = t('agentUsage.usedAmount', { amount: percentLabel(window.used_percent, i18n.resolvedLanguage) });
      const reset = window.reset_at > 0 || window.reset_after_seconds > 0
        ? t('agentUsage.resetAt', { time: formatResetAt(window) })
        : undefined;
      return <UsageRing
        key={index}
        percent={window.used_percent}
        label={window.limit_window_seconds > 0 ? label : '—'}
        ariaLabel={`${title} · ${used}`}
        caption={showsPercent ? used : undefined}
        title={<>
          <span className="usage-tip-line usage-tip-head">{title} · {used}</span>
          {reset && <span className="usage-tip-line">{reset}</span>}
        </>}
      />;
    })}
    {usage.spend_limit && <CodexSpendRing spend={usage.spend_limit} />}
  </>;
}

function CodexSpendRing({ spend }: { spend: CodexSpendLimit }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage;
  const used = codexSpendUsed(spend);
  const percent = spend.used_percent ?? (used != null && spend.limit != null && spend.limit > 0
    ? used / spend.limit * 100
    : spend.reached ? 100 : undefined);
  const percentText = percent == null ? undefined : percentLabel(percent, locale);
  const amount = (value: number, unit: string | undefined) => formatCodexSpendAmount(value, unit, locale, t);
  const cap = spend.limit == null ? undefined : amount(spend.limit, spend.unit);
  const numeratorUnit = cap && spend.unit?.trim().toLowerCase() !== 'usd' ? undefined : spend.unit;
  const usedAmount = used == null ? undefined : amount(used, numeratorUnit);
  const ratio = usedAmount && cap ? `${usedAmount} / ${cap}` : undefined;
  const usedLine = usedAmount && t('agentUsage.usedAmount', { amount: ratio ?? usedAmount });
  const percentLine = percentText && t('agentUsage.usedAmount', { amount: percentText });
  const capLine = !usedAmount && cap ? t('agentUsage.codexSpendCap', { amount: cap }) : undefined;
  const title = t(spend.reached ? 'agentUsage.codexSpendReached' : 'agentUsage.codexSpendLimit');
  const value = [percentLine, usedLine].filter(Boolean).join(' · ') || t('agentUsage.codexUsageUnavailable');

  return <UsageRing
    percent={percent}
    label={percentText ?? '—'}
    ariaLabel={`${title} · ${value}`}
    caption={ratio ?? usedLine ?? capLine ?? t('settings.codexAccounts.spend')}
    title={<>
      <span className="usage-tip-line usage-tip-head">{title}</span>
      {percentLine && <span className="usage-tip-line">{percentLine}</span>}
      {usedLine && <span className="usage-tip-line">{usedLine}</span>}
      {capLine && <span className="usage-tip-line">{capLine}</span>}
      {!percentLine && !usedLine && <span className="usage-tip-line">{value}</span>}
      {spend.reset_at != null && spend.reset_at > 0 && (
        <span className="usage-tip-line">{t('agentUsage.resetAt', { time: formatQuotaDate(spend.reset_at) })}</span>
      )}
    </>}
  />;
}
