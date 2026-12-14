import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  codexSpendUsed, formatCodexSpendAmount, formatCodexWindowLabel, formatQuotaDate, formatResetAt, formatWindowLabel,
  type CodexSpendLimit, type CodexUsage,
} from '../utils/aiProviderUsage';
import { HoverTip, UsageRing } from './UsageRing';
import './CodexUsageIndicators.css';

type UsageDisplay = 'ring' | 'bar';

function percentLabel(percent: number, locale: string | undefined) {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
    .format(Math.max(0, Math.min(100, percent)) / 100);
}

function CodexUsageIndicator({ display, label, ringLabel, percent, usedLabel, caption, ariaLabel, tip }: {
  display: UsageDisplay;
  label: string;
  ringLabel: string;
  percent?: number;
  usedLabel?: string;
  caption?: string;
  ariaLabel: string;
  tip: ReactNode;
}) {
  if (display === 'ring') {
    return <UsageRing label={ringLabel} percent={percent} caption={caption} ariaLabel={ariaLabel} title={tip} />;
  }

  const used = percent == null ? undefined : Math.max(0, Math.min(100, percent));
  return <HoverTip tip={tip} ariaLabel={ariaLabel}>
    <span className="codex-quota-bar">
      <span className="codex-quota-caption">
        <span>{label}</span>
        {usedLabel && <strong>{usedLabel}</strong>}
      </span>
      {used != null && <meter max={100} value={used} aria-hidden="true"
        data-tone={used >= 80 ? 'danger' : used >= 50 ? 'warning' : undefined} />}
      {caption && <span className="codex-quota-amount">{caption}</span>}
    </span>
  </HoverTip>;
}

export function CodexUsageIndicators({ usage, display = 'ring', showPercentages = false }: {
  usage: CodexUsage; display?: UsageDisplay; showPercentages?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const hasRateWindow = Boolean(usage.primary_window || usage.secondary_window);
  const showResetCredits = display === 'ring' && (usage.reset_credits > 0 || (hasRateWindow && !usage.spend_limit));

  return <>
    {[usage.primary_window, usage.secondary_window].map((window, index) => {
      if (!window) return null;
      const ringLabel = window.limit_window_seconds > 0 ? formatWindowLabel(window.limit_window_seconds) : '—';
      const label = display === 'bar' || window.limit_window_seconds <= 0
        ? formatCodexWindowLabel(window.limit_window_seconds, t)
        : ringLabel;
      const amount = percentLabel(window.used_percent, i18n.resolvedLanguage);
      const used = t('aiProviderUsage.usedAmount', { amount });
      const reset = window.reset_at > 0 || window.reset_after_seconds > 0
        ? t('aiProviderUsage.resetAt', { time: formatResetAt(window) })
        : undefined;
      return <CodexUsageIndicator
        key={index}
        display={display}
        label={label}
        ringLabel={ringLabel}
        percent={window.used_percent}
        usedLabel={used}
        caption={showPercentages && display === 'ring' ? amount : undefined}
        ariaLabel={`${label} · ${used}`}
        tip={<>
          <span className="usage-tip-line usage-tip-head">{label} · {used}</span>
          {reset && <span className="usage-tip-line">{reset}</span>}
        </>}
      />;
    })}
    {showResetCredits && <CodexResetCreditIndicator usage={usage} />}
    {usage.spend_limit && <CodexSpendIndicator spend={usage.spend_limit} display={display} />}
  </>;
}

function CodexResetCreditIndicator({ usage }: { usage: CodexUsage }) {
  const { t } = useTranslation();
  const title = t('settings.codexAccounts.resetCardSummary', { count: usage.reset_credits });
  return <UsageRing
    percent={usage.reset_credits > 0 ? 100 : 0}
    label={String(usage.reset_credits)}
    tone={usage.reset_credits > 0 ? 'credit' : 'credit-empty'}
    ariaLabel={title}
    title={<>
      <span className="usage-tip-line usage-tip-head">{title}</span>
      {(usage.reset_credit_expiries ?? []).map((expiry, index) => (
        <span key={index} className="usage-tip-line">
          {t('aiProviderUsage.creditExpiry', { time: formatQuotaDate(expiry) })}
        </span>
      ))}
    </>}
  />;
}

function CodexSpendIndicator({ spend, display }: { spend: CodexSpendLimit; display: UsageDisplay }) {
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
  const usedLine = usedAmount && t('aiProviderUsage.usedAmount', { amount: ratio ?? usedAmount });
  const percentLine = percentText && t('aiProviderUsage.usedAmount', { amount: percentText });
  const capLine = !usedAmount && cap ? t('aiProviderUsage.codexSpendCap', { amount: cap }) : undefined;
  const title = t(spend.reached ? 'aiProviderUsage.codexSpendReached' : 'aiProviderUsage.codexSpendLimit');
  const unavailable = !percentLine && !usedLine ? t('aiProviderUsage.codexUsageUnavailable') : undefined;
  const value = [percentLine, usedLine ?? capLine].filter(Boolean).join(' · ') || unavailable;
  const spending = t('settings.codexAccounts.spend');
  const caption = ratio ?? usedLine ?? capLine ?? (display === 'ring' ? spending : unavailable);

  return <CodexUsageIndicator
    display={display}
    label={spend.reached ? title : spending}
    ringLabel={percentText ?? '—'}
    percent={percent}
    usedLabel={percentLine}
    ariaLabel={[title, value].filter(Boolean).join(' · ')}
    caption={caption}
    tip={<>
      <span className="usage-tip-line usage-tip-head">{title}</span>
      {percentLine && <span className="usage-tip-line">{percentLine}</span>}
      {usedLine && <span className="usage-tip-line">{usedLine}</span>}
      {capLine && <span className="usage-tip-line">{capLine}</span>}
      {unavailable && <span className="usage-tip-line">{unavailable}</span>}
      {spend.reset_at != null && spend.reset_at > 0 && (
        <span className="usage-tip-line">{t('aiProviderUsage.resetAt', { time: formatQuotaDate(spend.reset_at) })}</span>
      )}
    </>}
  />;
}
