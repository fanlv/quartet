import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  aiProviderUsageProvider,
  CODEX_ACCOUNT_CHANGED_EVENT,
  CODEX_ACCOUNT_STORAGE_KEY,
  codexPlanLabel,
  fetchAIProviderUsage,
  fetchAIProviderVersion,
  formatQuotaDate,
  formatResetAt,
  formatWindowLabel,
  getCachedUsage,
  getCachedVersion,
  prettifyPlan,
  setCachedUsage,
  setCachedVersion,
  type AIProviderUsageProvider,
  type CodexUsage,
  type ClaudeUsage,
  type AntigravityUsage,
  type KimiUsage,
  type QoderUsage,
  type CursorUsage,
  type CodeBuddyUsage,
  type UsageWindow,
} from '../utils/aiProviderUsage';
import { CodexUsageIndicators } from './CodexUsageIndicators';
import { CodexAccountSwitcher } from './CodexAccountSwitcher';
import { HoverTip, UsageErrorTip, UsageRing } from './UsageRing';
import './AIProviderUsageCard.css';

interface AIProviderUsageCardProps {
  aiProviderType?: string;
  displayName?: string;
  refreshKey?: number;
  showPercentages?: boolean;
  canSwitchCodexAccount?: boolean;
}

function pctClass(pct: number): string {
  if (pct >= 80) return 'pct-hi';
  if (pct >= 50) return 'pct-mid';
  return 'pct-lo';
}

// Credit counts come back as floats (300.0); show whole numbers cleanly and keep
// at most one decimal for fractional pools.
function formatCredits(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

// CNY amounts from the Token 看板 API: whole amounts stay clean (¥1400),
// fractional ones keep two decimals (625.7965 -> ¥625.80).
function formatCNY(n: number): string {
  return Number.isInteger(n)
    ? n.toLocaleString()
    : n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function UsageErrorIndicator({ message }: { message: string }) {
  const { t } = useTranslation();
  return <UsageErrorTip message={message} label={t('aiProviderUsage.error')} />;
}

interface AntigravityWindow {
  label: string;
  value: UsageWindow;
  withDate?: boolean;
}

/** Antigravity exposes two independent quota pools. A named, two-row meter is
 *  easier to scan than four adjacent rings: the model, window, percentage and
 *  pressure are all visible without opening the tooltip. */
function AntigravityQuotaGroup({
  name,
  windows,
  ringTitle,
}: {
  name: string;
  windows: AntigravityWindow[];
  ringTitle: (label: string, value: UsageWindow, withDate?: boolean) => ReactNode;
}) {
  const { t } = useTranslation();

  return (
    <HoverTip
      tip={
        <>
          <span className="usage-tip-line usage-tip-head">
            {name} · {t('aiProviderUsage.used')}
          </span>
          {windows.map((window) => (
            <span key={window.label} className="usage-tip-line">
              {ringTitle(`${name} ${window.label}`, window.value, window.withDate)}
            </span>
          ))}
        </>
      }
    >
      <span
        className="usage-provider-quota"
        aria-label={`${name} ${t('aiProviderUsage.used')}, ${windows
          .map((window) => `${window.label} ${Math.round(window.value.used_percent)}%`)
          .join(', ')}`}
      >
        <span className="usage-provider-quota-head">
          <strong>{name}</strong>
          <span>{t('aiProviderUsage.used')}</span>
        </span>
        {windows.map((window) => {
          const percent = Math.max(0, Math.min(100, window.value.used_percent));
          const tier = pctClass(percent);
          return (
            <span key={window.label} className="usage-window-row">
              <span className="usage-window-period">{window.label}</span>
              <strong className={tier}>{Math.round(percent)}%</strong>
              <span className="usage-window-bar" aria-hidden="true">
                <span className={`usage-window-fill ${tier}`} style={{ width: `${percent}%` }} />
              </span>
            </span>
          );
        })}
      </span>
    </HoverTip>
  );
}

/** Horizontal percent pill for one named quota lane. Cursor labels its lanes
 *  with words (plan total / Auto / API / Grok Bot) instead of the short window
 *  durations the rings were built for, and a word does not fit inside a 20px
 *  ring. The pill shows the lane name and its percentage directly — the used
 *  share tints the pill from the left — so nothing needs hovering to be read;
 *  the reset time still lives in the shared tooltip. */
function UsageLanePill({
  label,
  usedPercent,
  tip,
  emphasis,
}: {
  label: string;
  usedPercent?: number;
  tip: ReactNode;
  emphasis?: boolean;
}) {
  const { t } = useTranslation();
  const percent = usedPercent == null ? undefined : Math.max(0, Math.min(100, usedPercent));
  const tier = percent == null ? '' : pctClass(percent);
  const percentLabel = percent == null ? '' : `${Math.round(percent)}%`;

  return (
    <HoverTip tip={tip} ariaLabel={percentLabel ? `${label} · ${t('aiProviderUsage.used')} ${percentLabel}` : label}>
      <span className={`usage-lane ${tier}${emphasis ? ' is-total' : ''}`}>
        {percent != null && percent > 0 && (
          <span className={`usage-lane-fill ${tier}`} style={{ width: `${percent}%` }} aria-hidden="true" />
        )}
        <span className="usage-lane-label">{label}</span>
        {percentLabel && <strong className={`usage-lane-value ${tier}`}>{percentLabel}</strong>}
      </span>
    </HoverTip>
  );
}

/** Small refresh button shared by the quota card and the version chip. */
function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={`usage-inline-refresh ${loading ? 'spinning' : ''}`}
      onClick={onClick}
      disabled={loading}
      title={t('aiProviderUsage.refresh')}
      aria-label={t('aiProviderUsage.refresh')}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M23 4v6h-6M1 20v-6h6" />
        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
      </svg>
    </button>
  );
}

function CodexQuotaDetails({ value, showPercentages, canSwitchAccount }: {
  value: CodexUsage | null; showPercentages: boolean; canSwitchAccount: boolean;
}) {
  const { t } = useTranslation();
  const planLabel = codexPlanLabel(value?.plan_type, t);
  const email = value?.email?.trim();
  const plan = planLabel || t('aiProviderUsage.codexAccount');
  const planChip = <span className="usage-inline-plan">{plan}</span>;

  return (
    <>
      {value?.version && <span className="usage-inline-ver">{value.version}</span>}
      {canSwitchAccount ? <CodexAccountSwitcher plan={plan} email={email} />
        : email ? <HoverTip tip={email}>{planChip}</HoverTip> : planLabel && planChip}
      {value && !value.primary_window && !value.secondary_window && !value.spend_limit && (
        <span className="usage-lane-label">{t('aiProviderUsage.codexUsageUnavailable')}</span>
      )}
      {value && <CodexUsageIndicators usage={value} showPercentages={showPercentages} />}
    </>
  );
}

/** Compact inline usage strip shown in the composer footer (after the
 *  image-upload button). Supported providers get their quota view; every other
 *  known ACP aiProvider gets a version chip. Returns null for aiProviders that are
 *  neither (no quota view and no parseable version, e.g. the built-in runner). */
export function AIProviderUsageCard({
  aiProviderType, displayName, refreshKey, showPercentages = false, canSwitchCodexAccount = false,
}: AIProviderUsageCardProps) {
  const provider = aiProviderUsageProvider(aiProviderType, displayName);
  if (provider && aiProviderType) return <AIProviderQuotaCard provider={provider} command={aiProviderType}
    refreshKey={refreshKey} showPercentages={showPercentages} canSwitchCodexAccount={canSwitchCodexAccount} />;
  if (aiProviderType) return <AIProviderVersionChip command={aiProviderType} refreshKey={refreshKey} />;
  return null;
}

/** Full quota view for supported AI Providers (rate-limit rings + version and any
 *  provider-specific plan details).
 *
 *  Switching aiProvider type keeps the previously-fetched plan info on screen (from
 *  a localStorage cache that also survives page reloads) and refreshes it
 *  asynchronously — the new data swaps in only once its request returns, so
 *  there is no loading flash. A failed refresh keeps the last cached data and
 *  exposes the full error through a compact warning control. */
function AIProviderQuotaCard({ provider, command, refreshKey, showPercentages, canSwitchCodexAccount }: {
  provider: AIProviderUsageProvider; command: string; refreshKey?: number; showPercentages: boolean; canSwitchCodexAccount: boolean;
}) {
  const { t } = useTranslation();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallbackVersion, setFallbackVersion] = useState(() => getCachedVersion(command));
  const requestSequence = useRef(0);
  const [codex, setCodex] = useState<CodexUsage | null>(
    () => (getCachedUsage('codex') as CodexUsage | null) ?? null,
  );
  const [claude, setClaude] = useState<ClaudeUsage | null>(
    () => (getCachedUsage('claude') as ClaudeUsage | null) ?? null,
  );
  const [antigravity, setAntigravity] = useState<AntigravityUsage | null>(
    () => (getCachedUsage('antigravity') as AntigravityUsage | null) ?? null,
  );
  const [kimi, setKimi] = useState<KimiUsage | null>(
    () => (getCachedUsage('kimi') as KimiUsage | null) ?? null,
  );
  const [qoder, setQoder] = useState<QoderUsage | null>(
    () => (getCachedUsage('qoder') as QoderUsage | null) ?? null,
  );
  const [cursor, setCursor] = useState<CursorUsage | null>(
    () => (getCachedUsage('cursor') as CursorUsage | null) ?? null,
  );
  const [codebuddy, setCodebuddy] = useState<CodeBuddyUsage | null>(
    () => (getCachedUsage('codebuddy') as CodeBuddyUsage | null) ?? null,
  );

  const load = useCallback((p: AIProviderUsageProvider) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    const probeVersion = () => {
      void fetchAIProviderVersion(command).then((version) => {
        if (sequence !== requestSequence.current) return;
        setCachedVersion(command, version);
        setFallbackVersion(version);
      }).catch(() => {
        // The quota response and its error remain usable without version metadata.
      });
    };
    fetchAIProviderUsage(p)
      .then((data) => {
        if (sequence !== requestSequence.current) return;
        setCachedUsage(p, data);
        if (p === 'codex') setCodex(data.codex ?? null);
        else if (p === 'claude') setClaude(data.claude ?? null);
        else if (p === 'antigravity') setAntigravity(data.antigravity ?? null);
        else if (p === 'kimi') setKimi(data.kimi ?? null);
        else if (p === 'qoder') setQoder(data.qoder ?? null);
        else if (p === 'cursor') setCursor(data.cursor ?? null);
        else if (p === 'codebuddy') setCodebuddy(data.codebuddy ?? null);
        if (!data[p]?.version) probeVersion();
      })
      .catch((reason: unknown) => {
        if (sequence !== requestSequence.current) return;
        // Preserve the last successful snapshot, but do not hide the live
        // refresh failure. The warning exposes the complete server message.
        setError(reason instanceof Error ? reason.message : String(reason));
        probeVersion();
      })
      .finally(() => {
        if (sequence === requestSequence.current) setLoading(false);
      });
    return () => {
      if (sequence === requestSequence.current) requestSequence.current += 1;
    };
  }, [command]);

  useEffect(() => () => { requestSequence.current += 1; }, []);

  useEffect(() => {
    setFallbackVersion(getCachedVersion(command));
    return load(provider);
  }, [command, provider, load, refreshKey]);

  useEffect(() => {
    if (provider !== 'codex') return;
    const refresh = () => { setCodex(null); load('codex'); };
    const onStorage = (event: StorageEvent) => { if (event.key === CODEX_ACCOUNT_STORAGE_KEY) refresh(); };
    window.addEventListener(CODEX_ACCOUNT_CHANGED_EVENT, refresh);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(CODEX_ACCOUNT_CHANGED_EVENT, refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, [provider, load]);

  const ringTitle = (label: string, w: UsageWindow, withDate?: boolean) => {
    const usage = `${label} · ${t('aiProviderUsage.usedAmount', { amount: `${Math.round(w.used_percent)}%` })}`;
    if (w.reset_at <= 0 && w.reset_after_seconds <= 0) return usage;
    return `${usage} · ${t('aiProviderUsage.resetAt', { time: formatResetAt(w, withDate) })}`;
  };

  const current =
    provider === 'codex'
      ? codex
      : provider === 'claude'
        ? claude
        : provider === 'antigravity'
          ? antigravity
          : provider === 'qoder'
            ? qoder
            : provider === 'kimi'
              ? kimi
              : provider === 'codebuddy'
                ? codebuddy
                : cursor;
  // Version comes from the usage payload when the provider includes one; a
  // payload without a version falls back to the probed `--version` chip that
  // leads the strip below.
  const currentVersion = current && 'version' in current ? current.version : undefined;

  return (
    <div className="ai-provider-usage-inline" data-testid="ai-provider-usage-card" data-provider={provider}>
      {/* Display convention: the version always leads the strip, before any
       *  plan / quota / spend info. Payloads without a version fall back to
       *  the probed CLI version here. */}
      {!currentVersion && fallbackVersion && <span className="usage-inline-ver">{fallbackVersion}</span>}
      {provider === 'codex' && <CodexQuotaDetails value={codex} showPercentages={showPercentages}
        canSwitchAccount={canSwitchCodexAccount} />}
      {loading && !current ? (
        <span className="usage-spin" aria-label={t('aiProviderUsage.loading')} />
      ) : provider === 'claude' && claude ? (
        <>
          {claude.version && <span className="usage-inline-ver">{claude.version}</span>}
          {claude.plan_type && <span className="usage-inline-plan">{prettifyPlan(claude.plan_type)}</span>}
          {[
            { label: '5h', window: claude.five_hour },
            { label: '7d', window: claude.seven_day },
            { label: 'Opus', window: claude.seven_day_opus },
            ...(claude.weekly_scoped ?? []).map((window) => ({ label: window.label, window })),
          ].map(({ label, window }, index) => {
            if (!window) return null;
            return (
              <UsageRing
                key={`${label}-${index}`}
                percent={window.used_percent}
                caption={showPercentages ? `${Math.round(window.used_percent)}%` : undefined}
                label={label}
                labelOutside
                title={ringTitle(label, window)}
              />
            );
          })}
          {claude.extra_usage?.is_enabled && (
            <HoverTip
              tip={t('aiProviderUsage.claudeExtraUsage', {
                used: formatCredits(claude.extra_usage.used_credits ?? 0),
                limit: claude.extra_usage.monthly_limit == null
                  ? '—'
                  : formatCredits(claude.extra_usage.monthly_limit),
                currency: claude.extra_usage.currency || 'USD',
              })}
            >
              <span className="usage-inline-metric">
                <b>{formatCredits(claude.extra_usage.used_credits ?? 0)}</b>
                <span>{claude.extra_usage.currency || 'USD'}</span>
              </span>
            </HoverTip>
          )}
        </>
      ) : provider === 'antigravity' && antigravity ? (
        <span className="usage-antigravity">
          {antigravity.version && <span className="usage-inline-ver">{antigravity.version}</span>}
          <span className="usage-antigravity-groups">
            {/* A single quota group belongs to Gemini, even in the Claude fields. */}
            {(antigravity.claude_5h || antigravity.claude_weekly) && (
              <AntigravityQuotaGroup
                name={antigravity.gemini_5h || antigravity.gemini_weekly ? 'Claude' : 'Gemini'}
                windows={[
                  ...(antigravity.claude_5h
                    ? [{ label: '5h', value: antigravity.claude_5h }]
                    : []),
                  ...(antigravity.claude_weekly
                    ? [{ label: '7d', value: antigravity.claude_weekly, withDate: true }]
                    : []),
                ]}
                ringTitle={ringTitle}
              />
            )}
            {(antigravity.gemini_5h || antigravity.gemini_weekly) && (
              <AntigravityQuotaGroup
                name="Gemini"
                windows={[
                  ...(antigravity.gemini_5h
                    ? [{ label: '5h', value: antigravity.gemini_5h }]
                    : []),
                  ...(antigravity.gemini_weekly
                    ? [{ label: '7d', value: antigravity.gemini_weekly, withDate: true }]
                    : []),
                ]}
                ringTitle={ringTitle}
              />
            )}
          </span>
        </span>
      ) : provider === 'qoder' && qoder ? (
        <>
          {qoder.version && <span className="usage-inline-ver">{qoder.version}</span>}
          <HoverTip
            tip={
              <>
                <span className="usage-tip-line usage-tip-head">
                  {t('aiProviderUsage.qoderUsed', { used: formatCredits(qoder.used), total: formatCredits(qoder.total) })}
                </span>
                {prettifyPlan(qoder.plan_type) && (
                  <span className="usage-tip-line">{prettifyPlan(qoder.plan_type)}</span>
                )}
                {qoder.expires_at ? (
                  <span className="usage-tip-line">
                    {t('aiProviderUsage.qoderExpires', { time: formatQuotaDate(qoder.expires_at) })}
                  </span>
                ) : null}
                {qoder.quota_exceeded && (
                  <span className="usage-tip-line">{t('aiProviderUsage.qoderExceeded')}</span>
                )}
              </>
            }
          >
            <span className="usage-inline-metric usage-qoder">
              <svg
                className="usage-metric-icon"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v10M15 9.3c0-1.3-1.3-2-3-2s-3 .7-3 2c0 2.6 6 1.6 6 4.2 0 1.3-1.3 2-3 2s-3-.7-3-2" />
              </svg>
              <b className={qoder.quota_exceeded ? 'pct-hi' : pctClass(qoder.used_percent)}>
                {formatCredits(qoder.used)}
              </b>
              <span className="usage-qoder-total">/ {formatCredits(qoder.total)}</span>
              <span className="usage-qoder-bar" aria-hidden="true">
                <span
                  className={`usage-qoder-fill ${qoder.quota_exceeded ? 'pct-hi' : pctClass(qoder.used_percent)}`}
                  style={{ width: `${Math.max(0, Math.min(100, qoder.used_percent))}%` }}
                />
              </span>
            </span>
          </HoverTip>
        </>
      ) : provider === 'codebuddy' && codebuddy ? (
        <>
          {codebuddy.version && <span className="usage-inline-ver">{codebuddy.version}</span>}
          <HoverTip
            tip={
              <>
                <span className="usage-tip-line usage-tip-head">
                  {t('aiProviderUsage.codebuddyUsed', {
                    used: codebuddy.cost != null ? `¥${formatCNY(codebuddy.cost)}` : codebuddy.cost_text,
                    total: codebuddy.quota != null ? `¥${formatCNY(codebuddy.quota)}` : codebuddy.quota_text,
                  })}
                </span>
                {codebuddy.quota == null && (
                  <span className="usage-tip-line">{t('aiProviderUsage.codebuddyQuotaUnavailable')}</span>
                )}
                {codebuddy.username && <span className="usage-tip-line">{codebuddy.username}</span>}
              </>
            }
          >
            <span className="usage-inline-metric usage-codebuddy" data-testid="codebuddy-usage">
              <b className={codebuddy.used_percent != null ? pctClass(codebuddy.used_percent) : ''}>
                {codebuddy.cost != null ? `¥${formatCNY(codebuddy.cost)}` : codebuddy.cost_text}
              </b>
              <span className="usage-qoder-total">
                / {codebuddy.quota != null ? `¥${formatCNY(codebuddy.quota)}` : codebuddy.quota_text}
              </span>
            </span>
          </HoverTip>
        </>
      ) : provider === 'kimi' && kimi ? (
        <>
          {kimi.version && <span className="usage-inline-ver">{kimi.version}</span>}
          {[kimi.weekly, kimi.five_hour].map((window, index) => {
            if (!window) return null;
            const label = formatWindowLabel(window.limit_window_seconds);
            return (
              <UsageRing
                key={index}
                percent={window.used_percent}
                caption={showPercentages ? `${Math.round(window.used_percent)}%` : undefined}
                label={label}
                labelOutside
                title={ringTitle(label, window)}
              />
            );
          })}
          {kimi.total && (
            <UsageRing
              percent={kimi.total.used_percent}
              caption={showPercentages ? `${Math.round(kimi.total.used_percent)}%` : undefined}
              label="Σ"
              labelOutside
              ariaLabel={ringTitle(t('aiProviderUsage.kimiTotal'), kimi.total)}
              title={
                <>
                  <span className="usage-tip-line usage-tip-head">
                    {ringTitle(t('aiProviderUsage.kimiTotal'), kimi.total)}
                  </span>
                  {kimi.parallel_limit ? (
                    <span className="usage-tip-line">
                      {t('aiProviderUsage.kimiParallel', { count: kimi.parallel_limit })}
                    </span>
                  ) : null}
                </>
              }
            />
          )}
        </>
      ) : provider === 'cursor' && cursor ? (
        <>
          {cursor.version && <span className="usage-inline-ver">{cursor.version}</span>}
          {prettifyPlan(cursor.membership_type) && (
            <span className="usage-inline-plan">{prettifyPlan(cursor.membership_type)}</span>
          )}
          <span className="usage-lane-group">
            {[
              // The plan total leads the row and carries the emphasis; Auto and
              // API are the lanes that add up to it.
              { label: t('aiProviderUsage.cursorTotal'), value: cursor.primary_window, withDate: true, emphasis: true },
              { label: 'Auto', value: cursor.secondary_window, withDate: true },
              { label: 'API', value: cursor.tertiary_window, withDate: true },
              // Grok Bot periods are not monthly; let the date prefix follow the
              // window length like the other providers.
              { label: 'Grok', value: cursor.grok_bot_window },
            ].map(({ label, value, withDate, emphasis }) => {
              if (!value) return null;
              return (
                <UsageLanePill
                  key={label}
                  label={label}
                  usedPercent={value.used_percent}
                  emphasis={emphasis}
                  tip={ringTitle(label, value, withDate)}
                />
              );
            })}
          </span>
        </>
      ) : null}

      <RefreshButton loading={loading} onClick={() => load(provider)} />
      {error && <UsageErrorIndicator message={error} />}
    </div>
  );
}

/** Version-only chip for known ACP AI Providers that have no quota view (traex,
 *  opencode, cursor, droid, qwen, ...). The version is fetched from the
 *  backend (`<bin> --version`) and cached per aiProvider command so switching aiProviders
 *  shows the last-probed version instantly while a fresh probe runs.
 *
 *  Version is supplementary, so the chip renders nothing until it actually has
 *  a version: aiProviders without a parseable version — or non-ACP aiProviders like the
 *  built-in runner — show no empty strip and no loading flash. */
function AIProviderVersionChip({ command, refreshKey }: { command: string; refreshKey?: number }) {
  const [version, setVersion] = useState<string>(() => getCachedVersion(command));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSequence = useRef(0);

  const load = useCallback((cmd: string) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    fetchAIProviderVersion(cmd)
      .then((v) => {
        if (sequence !== requestSequence.current) return;
        setCachedVersion(cmd, v);
        setVersion(v);
      })
      .catch((reason: unknown) => {
        if (sequence !== requestSequence.current) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (sequence === requestSequence.current) setLoading(false);
      });
    return () => {
      if (sequence === requestSequence.current) requestSequence.current += 1;
    };
  }, []);

  useEffect(() => () => { requestSequence.current += 1; }, []);

  useEffect(() => {
    // Swap to the cached version for the newly-selected AI Provider instantly, then
    // refresh it in the background.
    setVersion(getCachedVersion(command));
    return load(command);
  }, [command, load, refreshKey]);

  if (!version && !error) return null;

  return (
    <div className="ai-provider-usage-inline" data-testid="ai-provider-usage-card" data-provider="version">
      <span className="usage-inline-ver">{version}</span>
      <RefreshButton loading={loading} onClick={() => load(command)} />
      {error && <UsageErrorIndicator message={error} />}
    </div>
  );
}
