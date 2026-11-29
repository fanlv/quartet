import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CodexAccountUsageResponse, CodexResetCard } from '../../api/codexAccounts';
import type { CodexUsage } from '../../utils/agentUsage';

const usageKey = 'settings.codexAccounts';

function windowLabel(seconds: number, t: TFunction) {
  const units = [[86400, 'Days'], [3600, 'Hours'], [60, 'Minutes'], [1, 'Seconds']] as const;
  const unit = units.find(([size]) => seconds > 0 && seconds % size === 0);
  return unit ? t(`${usageKey}.window${unit[1]}`, { count: seconds / unit[0] }) : t(`${usageKey}.window`);
}

function QuotaMeter({ label, usedPercent, value }: { label: string; usedPercent?: number; value?: string }) {
  const { t, i18n } = useTranslation();
  const remaining = usedPercent == null ? undefined : Math.max(0, Math.min(100, 100 - usedPercent));
  const remainingLabel = remaining == null ? undefined : t(`${usageKey}.remainingPercent`, {
    percent: new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent', maximumFractionDigits: 1 }).format(remaining / 100),
  });

  return <div className="codex-usage-window">
    <div className="codex-quota-caption"><span>{label}</span><strong>{value ?? remainingLabel}</strong></div>
    {remaining != null && <meter min={0} max={100} value={remaining} aria-label={label} aria-valuetext={remainingLabel}
      className={remaining <= 20 ? 'low-quota' : undefined} />}
  </div>;
}

function spendAmount(value: number, unit: string | undefined, locale: string | undefined, t: TFunction) {
  const kind = unit?.toLowerCase();
  const amount = new Intl.NumberFormat(locale, kind === 'usd'
    ? { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' }
    : { maximumFractionDigits: 2 }).format(value);
  const suffix = kind === 'credit' || kind === 'credits' ? t('agentUsage.codexCredits') : unit;
  return kind === 'usd' || !suffix ? amount : `${amount} ${suffix}`;
}

export function CodexAccountQuota({ usage, formatTime }: { usage: CodexUsage; formatTime: (unix: number) => string }) {
  const { t, i18n } = useTranslation();
  const spend = usage.spend_limit;
  const firstExpiry = usage.reset_credit_expiries?.[0];
  const expiryLabel = usage.reset_credits > 1 ? 'earliestExpiry' : 'resetExpiry';

  let spendLabel: string | undefined;
  if (spend) {
    const amount = (value: number) => spendAmount(value, spend.unit, i18n.resolvedLanguage, t);
    if (spend.reached) spendLabel = t('agentUsage.codexSpendReached');
    else if (spend.remaining != null) spendLabel = t('agentUsage.codexSpendRemaining', { amount: amount(spend.remaining) });
    else if (spend.used_percent == null && spend.limit != null) spendLabel = t('agentUsage.codexSpendCap', { amount: amount(spend.limit) });
    else if (spend.used_percent == null && spend.used != null) spendLabel = t('agentUsage.codexSpendUsed', { amount: amount(spend.used) });
  }

  return <>
    {usage.primary_window || usage.secondary_window || spend ? <div className="codex-usage-grid">
      {[usage.primary_window, usage.secondary_window].map((window, index) => window && (
        <QuotaMeter key={index} label={windowLabel(window.limit_window_seconds, t)} usedPercent={window.used_percent} />
      ))}
      {spend && <QuotaMeter label={t(`${usageKey}.spend`)} usedPercent={spend.used_percent} value={spendLabel} />}
    </div> : <span className="codex-account-detail">{t('agentUsage.codexUsageUnavailable')}</span>}
    {!!firstExpiry && <p className="codex-account-detail">{t(`${usageKey}.${expiryLabel}`, { time: formatTime(firstExpiry) })}</p>}
  </>;
}

interface CodexAccountUsagePanelProps {
  snapshot: CodexAccountUsageResponse;
  formatTime: (unix: number) => string;
  disabled: boolean;
  onRedeem?: (card: CodexResetCard) => void;
}

export function CodexAccountUsagePanel({ snapshot, formatTime, disabled, onRedeem }: CodexAccountUsagePanelProps) {
  const { t, i18n } = useTranslation();
  const usage = snapshot.usage;
  const spend = usage.spend_limit;
  const cards: CodexResetCard[] = snapshot.reset_cards ?? (usage.reset_credit_expiries ?? []).map((expires_at) => ({ id: '', expires_at }));
  const windows = [usage.primary_window, usage.secondary_window].flatMap((window) => window && window.reset_at > 0 ? [window] : []);
  const amount = (value?: number) => value == null ? undefined : spendAmount(value, spend?.unit, i18n.resolvedLanguage, t);
  const spendDetails = [
    { label: 'spendUsed', value: amount(spend?.used) },
    { label: 'spendCap', value: amount(spend?.limit) },
    { label: 'spendRemaining', value: amount(spend?.remaining) },
    { label: 'resetTime', value: spend?.reset_at ? formatTime(spend.reset_at) : undefined },
  ].filter(({ value }) => value !== undefined);

  if (!windows.length && !spendDetails.length && usage.reset_credits <= 0) return null;

  return <section className="codex-account-detail-panel">
    {windows.length > 0 && <div className="codex-account-detail-group">
      <h5>{t(`${usageKey}.quotaReset`)}</h5>
      <dl className="codex-detail-fields">
        {windows.map((window, index) => <div key={index}>
          <dt>{windowLabel(window.limit_window_seconds, t)}</dt>
          <dd>{formatTime(window.reset_at)}</dd>
        </div>)}
      </dl>
    </div>}
    {spendDetails.length > 0 && <div className="codex-account-detail-group">
      <h5>{t('agentUsage.codexSpendLimit')}</h5>
      <dl className="codex-detail-fields">
        {spendDetails.map(({ label, value }) => <div key={label}><dt>{t(`${usageKey}.${label}`)}</dt><dd>{value}</dd></div>)}
      </dl>
    </div>}
    {usage.reset_credits > 0 && <div className="codex-account-detail-group">
      <h5>{t(`${usageKey}.resetCards`)}</h5>
      {cards.length > 0 && <ul className="codex-reset-cards" role="list">
        {cards.map((card, index) => {
          const time = card.expires_at ? formatTime(card.expires_at) : undefined;
          const expiry = time ?? t(`${usageKey}.${card.never_expires ? 'neverExpires' : 'expiryUnknown'}`);
          const expiryLabel = time ? t(`${usageKey}.resetExpiry`, { time }) : expiry;
          return <li key={card.id || index} className="codex-reset-card">
            <span className="codex-reset-card-label">{t(`${usageKey}.expiryTime`)}</span>
            <strong>{expiry}</strong>
            {onRedeem && card.id && <button type="button" disabled={disabled}
              aria-label={t(`${usageKey}.useResetWithExpiry`, { expiry: expiryLabel })}
              onClick={() => onRedeem(card)}>{t(`${usageKey}.useReset`)}</button>}
          </li>;
        })}
      </ul>}
      {cards.length < usage.reset_credits && !snapshot.reset_cards_error && (
        <p className="codex-account-hint">{t(`${usageKey}.resetDetailsUnavailable`)}</p>
      )}
    </div>}
  </section>;
}
