import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { fetchCodexAccounts, mutateCodexAccount, type CodexAccountsResponse } from '../api/codexAccounts';
import { useCodexAccountUsage } from '../hooks/useCodexAccountUsage';
import { codexPlanLabel, notifyCodexAccountChanged, notifyCodexUsageChanged } from '../utils/aiProviderUsage';
import { CodexUsageIndicators } from './CodexUsageIndicators';
import { FormDialog } from './FormDialog';

export function CodexAccountSwitcher({ plan, email }: { plan: string; email?: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = t('settings.codexAccounts.switchTitle');

  return <>
    <button
      type="button"
      className="usage-inline-switch"
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={email ? [label, email].join(' · ') : label}
      onClick={() => setOpen(true)}
    >
      <span className="usage-inline-plan">
        {plan}
        <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" aria-hidden="true">
          <path d="m3 4.5 3 3 3-3" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </button>
    {open && createPortal(<CodexAccountSwitchDialog onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function CodexSwitchAccountUsage({ accountId, revision, hasSubscription, blockedReason, switching, onRetry }: {
  accountId?: string;
  revision: string;
  hasSubscription: boolean;
  blockedReason?: string;
  switching: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  const { snapshot, loading, error } = useCodexAccountUsage(accountId, hasSubscription && !blockedReason ? revision : undefined);
  const failure = blockedReason || error;
  if (failure) return <details className="codex-switch-usage-error">
    <summary>{t(blockedReason ? 'settings.codexAccounts.usageBlocked' : 'settings.codexAccounts.usageError')}</summary>
    <pre className="codex-switch-error">{failure}</pre>
    <button type="button" className="timer-button" disabled={switching} onClick={onRetry}>{t('settings.codexAccounts.retry')}</button>
  </details>;
  if (loading) return <span>{t('aiProviderUsage.loading')}</span>;
  if (!hasSubscription) return <span>{t('settings.codexAccounts.usageAPIKey')}</span>;

  const usage = snapshot?.usage;
  const plan = codexPlanLabel(usage?.plan_type, t);
  const hasWindows = Boolean(usage?.primary_window || usage?.secondary_window);
  const showResetCredits = usage && (usage.reset_credits > 0 || (hasWindows && !usage.spend_limit));

  return <>
    {(plan || showResetCredits) && <div className="codex-switch-usage-heading">
      {plan && <strong>{plan}</strong>}
      {showResetCredits && <span>{t('settings.codexAccounts.resetCardSummary', { count: usage.reset_credits })}</span>}
    </div>}
    {usage && (hasWindows || usage.spend_limit) ? <div className="codex-usage-bars">
      <CodexUsageIndicators usage={usage} display="bar" />
    </div> : <span>{t('aiProviderUsage.codexUsageUnavailable')}</span>}
  </>;
}

function CodexAccountSwitchDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<CodexAccountsResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [switching, setSwitching] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchCodexAccounts(controller.signal).then(
      result => {
        if (controller.signal.aborted) return;
        setSnapshot(result);
        if (attempt > 0) notifyCodexUsageChanged();
      },
      reason => { if (!controller.signal.aborted) setError(String(reason)); },
    );
    return () => controller.abort();
  }, [attempt]);

  const current = snapshot?.current.account;
  const alternatives = snapshot?.accounts.filter(account => account.id !== snapshot.current.managed_id) ?? [];
  const accounts = current ? [current, ...alternatives] : alternatives;
  const label = (key: string) => t('settings.codexAccounts.' + key);

  const retry = () => {
    if (pending.current) return;
    setSnapshot(null);
    setError('');
    setAttempt(value => value + 1);
  };

  const activate = async (accountId: string) => {
    if (!snapshot || pending.current) return;
    pending.current = true;
    setSwitching(true);
    setError('');
    try {
      const result = await mutateCodexAccount(snapshot, 'activate', accountId);
      notifyCodexAccountChanged();
      if (result.warning) {
        setSnapshot(result);
        setError(result.warning);
      } else {
        onClose();
      }
    } catch (reason) {
      // Reload the current revisions before another switch, including after a lost response.
      setSnapshot(null);
      setError(String(reason));
    } finally {
      pending.current = false;
      setSwitching(false);
    }
  };

  return (
    <FormDialog
      title={label('switchTitle')}
      compact
      busy={switching}
      onClose={onClose}
      onSubmit={event => { event.preventDefault(); event.stopPropagation(); }}
      actions={error && !snapshot && (
        <button type="button" className="timer-button" onClick={retry}>{label('retry')}</button>
      )}
    >
      {error && <pre className="codex-switch-error" role="alert">{error}</pre>}
      {switching && <p className="form-dialog-message" role="status">{label('switchingAccount')}</p>}
      {!snapshot && !error && <p className="form-dialog-message" role="status">{label('loadingAccounts')}</p>}
      {snapshot && accounts.length > 0 && <ul className="codex-switch-list" role="list">
        {accounts.map(account => {
          const active = account === current;
          const name = account.name || account.email || label(account.auth_type === 'api_key' ? 'apiKey' : 'localAccount');
          return <li className="codex-switch-account" key={active ? 'current' : account.id}>
            <button
              type="button"
              className="timer-button codex-switch-option"
              aria-current={active || undefined}
              disabled={active || switching}
              onClick={() => { void activate(account.id); }}
            >
              <span className="codex-switch-identity">
                <strong>{name}</strong>
                {account.email && account.email !== name && <small>{account.email}</small>}
              </span>
              {active && <span className="codex-switch-current">{label('active')}</span>}
            </button>
            <div className="codex-switch-usage">
              <CodexSwitchAccountUsage accountId={active ? undefined : account.id}
                revision={active ? snapshot.live_revision : snapshot.revision}
                hasSubscription={account.auth_type === 'chatgpt'} blockedReason={active ? snapshot.current.blocked_reason : undefined}
                switching={switching} onRetry={retry} />
            </div>
          </li>;
        })}
      </ul>}
      {snapshot && alternatives.length === 0 && <p className="form-dialog-message">
        {label(current ? 'noOtherAccounts' : 'emptyTitle')}
      </p>}
    </FormDialog>
  );
}
