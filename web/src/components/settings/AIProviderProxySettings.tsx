import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  cancelProxyDownload, deleteProxySubscription, fetchAIProviderProxy, fetchProxyBinding, saveProxyBinding, startProxyOperation,
} from '../../api/aiProviderProxy';
import type { AIProviderProxyBinding, AIProviderProxyStatus, ProxyAction, ProxyNode, ProxySubscription } from '../../api/aiProviderProxy';
import { formatBytes, formatCompactCapacity } from '../../utils/bytes';
import { ChatActivityIcon } from '../ComposerIcons';
import { FormDialog } from '../FormDialog';
import { RefreshIcon } from '../RefreshButton';
import { TimerIcon } from '../TimerPresentation';
import './AIProviderProxySettings.css';

const translation = { keyPrefix: 'settings.proxy' };
type Operation = NonNullable<AIProviderProxyStatus['operation']>;
type Mutation = ProxyAction['kind'] | 'delete' | 'warp-cancel-download';
type Dialog =
  | { kind: 'uninstall' | 'warp-uninstall' | 'warp-logout' }
  | { kind: 'delete'; id: string; name: string }
  | { kind: 'details'; error: string };

function isActive(operation?: Operation) {
  return !!operation && operation.phase !== 'done' && operation.phase !== 'failed';
}

function delayOrder(node: ProxyNode) {
  if (!node.test) return Number.MAX_SAFE_INTEGER - 1;
  return node.test.error ? Number.MAX_SAFE_INTEGER : node.test.delay_ms;
}

function latencyTone(test: ProxyNode['test']) {
  if (!test) return 'neutral';
  if (test.error) return 'red';
  if (test.delay_ms < 200) return 'green';
  return test.delay_ms < 500 ? 'amber' : 'orange';
}

const coreTone = {
  ready: 'green', starting: 'amber', maintenance: 'amber', error: 'red', disabled: 'neutral', uninstalled: 'neutral',
};

function ProxyActionsMenu({ name, disabled, children }: { name: string; disabled?: boolean; children: ReactNode }) {
  const { t } = useTranslation(undefined, translation);
  const id = useId();
  const label = t('actionsFor', { name });
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    if (!trigger.current || !menu.current) {
      setOpen(false);
      return;
    }
    const button = trigger.current.getBoundingClientRect();
    const panel = menu.current;
    const inset = 8;
    const gap = 4;
    const below = window.innerHeight - button.bottom - gap - inset;
    const above = button.top - gap - inset;
    const opensAbove = panel.offsetHeight > below && above > below;
    panel.style.maxHeight = `${opensAbove ? above : below}px`;
    panel.style.left = `${Math.max(inset, button.right - panel.offsetWidth)}px`;
    panel.style.top = `${opensAbove ? button.top - gap - panel.offsetHeight : button.bottom + gap}px`;

    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnMove = (event: Event) => {
      if (event.target instanceof Node && panel.contains(event.target)) return;
      if (panel.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
      setOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    window.addEventListener('scroll', closeOnMove, true);
    window.addEventListener('resize', closeOnMove);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress);
      window.removeEventListener('scroll', closeOnMove, true);
      window.removeEventListener('resize', closeOnMove);
    };
  }, [open, disabled]);

  const expanded = open && !disabled;
  const close = () => {
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  };

  return (
    <div className="ai-provider-proxy-overflow" ref={root}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={event => {
        if (expanded && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      <button type="button" className="ai-provider-proxy-more" ref={trigger} aria-label={label} title={label} disabled={disabled}
        aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">⋯</span>
      </button>
      {expanded && (
        <div id={id} className="ai-provider-proxy-menu" ref={menu} role="group" aria-label={label}
          onClick={event => {
            if ((event.target as Element).closest('button')) close();
          }}>
          {children}
        </div>
      )}
    </div>
  );
}

function ProxyCardHeading({ title, status, tone, version, icon }: {
  title: string; status?: string; tone?: string; version?: string; icon: ReactNode;
}) {
  return (
    <div className="ai-provider-proxy-heading">
      <span className="ai-provider-proxy-heading-icon">{icon}</span>
      <div className="ai-provider-proxy-identity">
        <h3 className="settings-section-title">{title}</h3>
        {(status || version) && (
          <div className="ai-provider-proxy-meta">
            {status && <span className="ai-provider-proxy-state" data-tone={tone}>{status}</span>}
            {version && <span className="ai-provider-proxy-version">{version}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

function ProxyOperationStatus({ operation, pending, onCancel }: {
  operation?: Operation; pending?: Mutation; onCancel: (id: string) => void;
}) {
  const { t, i18n } = useTranslation(undefined, translation);
  const kind = operation?.kind ?? pending;
  const phase = operation?.cancelled ? 'cancelled' : (operation?.phase ?? 'working');
  const active = isActive(operation) || pending !== undefined;
  const total = operation?.total ?? 0;
  const completed = operation?.completed ?? 0;
  const warp = kind?.startsWith('warp-');
  const warpPackagePhase = warp && ['downloading', 'verifying', 'installing', 'cancelling', 'cancelled'].includes(phase);
  let label = t((warpPackagePhase ? 'warp.phase.' : 'phase.') + phase);
  const locale = i18n.resolvedLanguage || i18n.language;
  let amount: string | undefined;
  if (total > 0) {
    amount = warp ? formatCompactCapacity(completed, total, locale) : `${completed} / ${total}`;
  } else if (warp && completed > 0) {
    amount = formatBytes(completed, locale);
  }
  if (kind === 'test' && active) label = t('phase.testing');
  if (kind === 'test' && phase === 'done') label = t('testComplete');
  if (kind === 'refresh' && phase === 'working') label = t('phase.refreshing');
  if (kind === 'add' && active) label = t('adding');
  return (
    <div className="ai-provider-proxy-progress" data-active={active} data-failed={phase === 'failed'}>
      <div className="ai-provider-proxy-progress-label" role="status">
        <span className="ai-provider-proxy-progress-title">
          {phase === 'done' && <TimerIcon name="check" />}
          {label}
        </span>
        {amount && <span className="ai-provider-proxy-progress-amount">{amount}</span>}
      </div>
      {active && (
        <progress aria-label={label} max={total || undefined} value={total ? completed : undefined} />
      )}
      {operation?.can_cancel && (
        <div className="ai-provider-proxy-actions">
          <button type="button" disabled={pending !== undefined} onClick={() => onCancel(operation.id)}>
            {t('warp.cancelDownload')}
          </button>
        </div>
      )}
    </div>
  );
}

function WarpSettings({ warp, active, busy, errors, onAction, onDialog }: {
  warp: NonNullable<AIProviderProxyStatus['warp']>;
  active: boolean;
  busy: boolean;
  errors: ReadonlySet<string>;
  onAction: (action: ProxyAction) => void;
  onDialog: (dialog: Dialog) => void;
}) {
  const { t } = useTranslation(undefined, translation);
  const [port, setPort] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [team, setTeam] = useState('');
  const [authorization, setAuthorization] = useState('');
  const canAuthorize = warp.can_authorize === true;
  const personal = warp.account === 'free' || warp.account === 'unlimited';
  const managed = warp.account === 'organization';
  const proxyConnected = warp.connected && warp.local_proxy;
  const canConnect = warp.local_proxy || (personal && !warp.connected);
  const fixedPort = warp.connected || !personal ? warp.local_proxy_port : undefined;
  const portValue = fixedPort ?? (port || warp.local_proxy_port || warp.port);
  const selectedPort = Number(portValue);
  const validPort = Number.isInteger(selectedPort) && selectedPort > 0 && selectedPort <= 65535;
  const connectionStatus = !warp.version ? 'missing' : proxyConnected ? 'connected' :
    warp.connected ? 'connectedOutsideProxy' : warp.registered ? 'disconnected' : 'unregistered';
  const proxyAction = (kind: 'warp-test' | 'warp-use' | 'warp-connect') =>
    onAction({ kind, warp_port: selectedPort });
  const managerAction = warp.manager_needs_update ? 'warp.updateManager' : 'warp.authorizeManager';

  return (
    <section className="ai-provider-proxy-card">
      <div className="ai-provider-proxy-card-header">
        <ProxyCardHeading title="Cloudflare WARP" version={warp.version} status={t('warp.' + connectionStatus)}
          tone={proxyConnected ? 'green' : warp.connected ? 'amber' : 'neutral'} icon={<ChatActivityIcon kind="globe" />} />
        <div className="ai-provider-proxy-actions">
          {!warp.version && (
            <button type="button" className="ai-provider-proxy-primary" disabled={busy || (!canAuthorize && !warp.manager)}
              onClick={() => onAction({ kind: canAuthorize ? 'warp-authorize-install' : 'warp-install' })}>
              {t(canAuthorize ? 'warp.authorizeAndInstall' : 'warp.install')}
            </button>
          )}
          {(warp.version || warp.registered) && (
            <ProxyActionsMenu name="Cloudflare WARP" disabled={busy}>
              {warp.registered && proxyConnected && <>
                <button type="button" disabled={!validPort} onClick={() => proxyAction('warp-test')}>{t('warp.test')}</button>
                {active && <button type="button" disabled={!validPort} onClick={() => proxyAction('warp-use')}>{t('warp.use')}</button>}
                <button type="button" onClick={() => onAction({ kind: 'warp-disconnect' })}>{t('warp.disconnect')}</button>
              </>}
              {warp.version && (canAuthorize ? (
                <button type="button" onClick={() => onAction({ kind: 'warp-authorize' })}>{t(managerAction)}</button>
              ) : <>
                <button type="button" disabled={!warp.manager} onClick={() => onAction({ kind: 'warp-update' })}>{t('warp.update')}</button>
                <button type="button" data-destructive disabled={!warp.manager}
                  onClick={() => onDialog({ kind: 'warp-uninstall' })}>{t('warp.uninstall')}</button>
              </>)}
              {warp.registered && (
                <button type="button" data-destructive onClick={() => onDialog({ kind: 'warp-logout' })}>{t('warp.logout')}</button>
              )}
            </ProxyActionsMenu>
          )}
        </div>
      </div>
      {(!warp.manager || warp.manager_needs_update) && !canAuthorize && <details className="ai-provider-proxy-help">
        <summary>{t('warp.managerSetup')}</summary>
        <p>{t(warp.manager_needs_update ? 'warp.updateManagerManually' : 'warp.authorize')}</p>
        <pre className="ai-provider-proxy-values">{'sudo /bin/sh scripts/warp-manager.sh setup "$(id -un)"'}</pre>
      </details>}
      {[...errors].map(detail => <pre className="ai-provider-proxy-error" key={detail} role="alert">{detail}</pre>)}
      {warp.version && !warp.registered && <div className="ai-provider-proxy-card-body ai-provider-proxy-registration">
        <label className="ai-provider-proxy-warp-terms">
          <input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />
          {t('warp.accept')}
        </label>
        <div className="ai-provider-proxy-links">
          <a href="https://www.cloudflare.com/application/terms/" target="_blank" rel="noreferrer">{t('warp.terms')}</a>
          <a href="https://www.cloudflare.com/application/privacypolicy/" target="_blank" rel="noreferrer">{t('warp.privacy')}</a>
        </div>
        <div className="ai-provider-proxy-actions">
          <button type="button" className="ai-provider-proxy-primary" disabled={busy || !accepted} onClick={() => onAction({ kind: 'warp-register', accepted })}>
            {t('warp.register')}
          </button>
        </div>
        <div className="ai-provider-proxy-field-actions">
          <label>{t('warp.team')}
            <input className="settings-input" autoComplete="off" maxLength={63} value={team} disabled={busy}
              onChange={event => setTeam(event.target.value)} />
          </label>
          <div className="ai-provider-proxy-actions">
            <button type="button" disabled={busy || !accepted || !team.trim()}
              onClick={() => onAction({ kind: 'warp-login', team: team.trim().toLowerCase(), accepted })}>
              {t('warp.login')}
            </button>
          </div>
        </div>
        {warp.login_url && <a href={warp.login_url} target="_blank" rel="noreferrer">{t('warp.openLogin')}</a>}
        {warp.login_pending && <>
          <p className="ai-provider-proxy-muted">{t('warp.loginPending')}</p>
          <label>{t('warp.authorization')}
            <input className="settings-input" type="password" autoComplete="off" value={authorization} disabled={busy}
              onChange={event => setAuthorization(event.target.value)} />
          </label>
          <div className="ai-provider-proxy-actions">
            <button type="button" disabled={busy || !authorization.trim()} onClick={() => {
              onAction({ kind: 'warp-login-complete', url: authorization.trim() });
              setAuthorization('');
            }}>{t('warp.completeLogin')}</button>
          </div>
        </>}
      </div>}
      {warp.registered && <div className="ai-provider-proxy-card-body">
        <div className="ai-provider-proxy-field-actions ai-provider-proxy-warp-port">
          {canConnect && fixedPort === undefined ? (
            <label>{t('warp.port')}
              <input className="settings-input" type="number" min={1} max={65535} inputMode="numeric"
                value={portValue} disabled={busy} onChange={event => setPort(event.target.value)} />
            </label>
          ) : (
            <dl className="ai-provider-proxy-facts ai-provider-proxy-port-value">
              <div><dt>{t('warp.port')}</dt><dd><code>{portValue}</code></dd></div>
            </dl>
          )}
          {canConnect && (!proxyConnected || !active) && (
            <div className="ai-provider-proxy-actions">
              <button type="button" className="ai-provider-proxy-primary" disabled={busy || !validPort}
                onClick={() => proxyAction(proxyConnected ? 'warp-use' : 'warp-connect')}>
                {t(proxyConnected ? 'warp.use' : 'warp.connect')}
              </button>
            </div>
          )}
        </div>
        {(active || warp.latency_ms !== undefined) && (
          <div className="ai-provider-proxy-meta">
            {active && <span className="ai-provider-proxy-current">{t('warp.active')}</span>}
            {warp.latency_ms !== undefined && <span>{t('delay', { ms: warp.latency_ms })}</span>}
          </div>
        )}
        <details className="ai-provider-proxy-help" data-warning={!canConnect || undefined}>
          <summary>{t(canConnect ? 'warp.connectionHelp' : 'warp.setupRequired')}</summary>
          {!canConnect && <>
            <p>{t(managed ? 'warp.configureManaged' : 'warp.configureOnHost')}</p>
            {managed && <a href="https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#set-up-local-proxy-mode"
              target="_blank" rel="noreferrer">{t('warp.setupGuide')}</a>}
          </>}
          <p>{t('warp.scope')}</p>
          {canConnect && !proxyConnected && <p>{t('warp.connectFirst')}</p>}
          {(active || proxyConnected) && <p>{t('warp.aiProviderBinding')}</p>}
        </details>
      </div>}
    </section>
  );
}

function SubscriptionGroup({
  subscription, sortByDelay, ready, installed, busy, canDelete, onAction, onDialog,
}: {
  subscription: ProxySubscription;
  sortByDelay: boolean;
  ready: boolean;
  installed: boolean;
  busy: boolean;
  canDelete: boolean;
  onAction: (action: ProxyAction) => void;
  onDialog: (dialog: Dialog) => void;
}) {
  const { t, i18n } = useTranslation(undefined, translation);
  const [expanded, setExpanded] = useState(true);
  const listID = useId();
  const { id, name, nodes, changes, quota } = subscription;
  const locale = i18n.resolvedLanguage || i18n.language;
  const expiry = quota?.expires_at;
  let expiryLabel = t('quota.expiryUnknown');
  if (expiry === 0) {
    expiryLabel = t('quota.noExpiry');
  } else if (expiry !== undefined) {
    expiryLabel = t('quota.expires', { date: new Date(expiry * 1000).toLocaleDateString(locale) });
  }
  const visibleNodes = expanded && sortByDelay ? [...nodes].sort((a, b) => delayOrder(a) - delayOrder(b)) : nodes;
  return (
    <section className="ai-provider-proxy-subscription" aria-label={name}>
      <div className="ai-provider-proxy-subscription-header">
        <button type="button" className="ai-provider-proxy-disclosure" aria-expanded={expanded} aria-controls={listID}
          onClick={() => setExpanded(!expanded)}>
          <span className="ai-provider-proxy-chevron" aria-hidden="true" />
          <span>
            <strong>{name}</strong>
            <span className="ai-provider-proxy-muted">
              {t('nodeCount', { count: nodes.length })} · {new Date(subscription.updated_at).toLocaleString(locale)}
            </span>
          </span>
        </button>
        <ProxyActionsMenu name={name} disabled={busy && !canDelete}>
          <button type="button" disabled={busy || !installed || nodes.length === 0}
            onClick={() => onAction({ kind: 'test', subscription_id: id })}>{t('testGroup')}</button>
          <button type="button" disabled={busy} onClick={() => onAction({ kind: 'refresh', subscription_id: id })}>
            <span>{t('refresh')}</span><RefreshIcon />
          </button>
          <button type="button" data-destructive disabled={!canDelete}
            onClick={() => onDialog({ kind: 'delete', id, name })}>{t('deleteSubscription')}</button>
        </ProxyActionsMenu>
      </div>
      <div className="ai-provider-proxy-subscription-quota ai-provider-proxy-muted">
        {quota ? (
          <>
            <strong>{t('quota.remaining', { amount: formatCompactCapacity(quota.remaining_bytes, quota.total_bytes, locale) })}</strong>
            <span>{expiryLabel}</span>
            {quota.updated_at !== subscription.updated_at && (
              <span>{t('quota.updated', { date: new Date(quota.updated_at).toLocaleString(locale) })}</span>
            )}
          </>
        ) : t('quota.unavailable')}
      </div>
      {subscription.error && <pre className="ai-provider-proxy-error ai-provider-proxy-subscription-error" role="alert">{subscription.error}</pre>}
      <div id={listID} hidden={!expanded}>
        {expanded && <>
          {(changes.added > 0 || changes.updated > 0 || changes.removed > 0 || !!subscription.issues?.length) && (
            <div className="ai-provider-proxy-subscription-meta ai-provider-proxy-muted">
              {(changes.added > 0 || changes.updated > 0 || changes.removed > 0) && <div>{t('changes', changes)}</div>}
              {!!subscription.issues?.length && (
                <details>
                  <summary>{t('importIssues', { count: subscription.issues.length })}</summary>
                  <pre className="ai-provider-proxy-detail">{subscription.issues.join('\n')}</pre>
                </details>
              )}
            </div>
          )}
          {nodes.length === 0 ? <p className="ai-provider-proxy-subscription-meta ai-provider-proxy-muted">{t('noNodes')}</p> : (
            <ul className="ai-provider-proxy-nodes">
              {visibleNodes.map(node => {
                const current = node.selected && ready;
                const test = node.test;
                const failure = test?.error;
                return (
                  <li key={node.id} className="ai-provider-proxy-node" data-selected={node.selected || undefined}>
                    <div className="ai-provider-proxy-node-name">
                      <strong>{node.name}</strong>
                      <div className="ai-provider-proxy-meta">
                        <span>{node.protocol}</span>
                        {node.selected && <span className="ai-provider-proxy-current">{t(current ? 'inUse' : 'selected')}</span>}
                      </div>
                    </div>
                    <div className="ai-provider-proxy-node-controls">
                      {failure ? (
                        <button type="button" className="ai-provider-proxy-latency ai-provider-proxy-latency-error" data-tone="red"
                          title={t('testError')} onClick={() => onDialog({ kind: 'details', error: failure })}>
                          {t('testFailed')}
                          <span className="ai-provider-proxy-chevron" aria-hidden="true" />
                        </button>
                      ) : (
                        <span className="ai-provider-proxy-latency" data-tone={latencyTone(test)}>
                          {test ? t('delay', { ms: test.delay_ms }) : t('untested')}
                        </span>
                      )}
                      {installed && (
                        <ProxyActionsMenu name={node.name} disabled={busy}>
                          {!current && <button type="button" onClick={() => onAction({ kind: 'select', node_id: node.id })}>
                            {t('select')}
                          </button>}
                          <button type="button" onClick={() => onAction({ kind: 'test', node_id: node.id })}>
                            {t('test')}
                          </button>
                        </ProxyActionsMenu>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </>}
      </div>
    </section>
  );
}

export function AIProviderProxySettings() {
  const { t } = useTranslation(undefined, translation);
  const [status, setStatus] = useState<AIProviderProxyStatus>();
  const [pending, setPending] = useState<Mutation>();
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState<{ kind: Mutation; detail: string }>();
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [url, setURL] = useState('');
  const [sortByDelay, setSortByDelay] = useState(true);
  const [dialog, setDialog] = useState<Dialog>();
  const formID = useId();
  const request = useRef<{ controller: AbortController; mutation?: Mutation } | null>(null);
  const importOperation = useRef<string | undefined>(undefined);
  const operation = status?.operation;
  const active = isActive(operation);
  const busy = pending !== undefined || active;
  const adding = pending === 'add' || (active && operation?.kind === 'add');

  const closeImport = useCallback(() => {
    setShowForm(false);
    setName('');
    setURL('');
    importOperation.current = undefined;
  }, []);

  const run = useCallback(async (
    load: (signal: AbortSignal) => Promise<AIProviderProxyStatus>, mutation?: Mutation,
  ) => {
    if (request.current && (!mutation || request.current.mutation)) return;
    request.current?.controller.abort();
    const controller = new AbortController();
    request.current = { controller, mutation };
    if (mutation) {
      setPending(mutation);
      setActionError(undefined);
    }
    try {
      const next = await load(controller.signal);
      if (controller.signal.aborted) return;
      setStatus(next);
      setLoadError('');
      if (mutation === 'add') importOperation.current = next.operation?.id;
      if (importOperation.current && (next.operation?.id !== importOperation.current || !isActive(next.operation))) {
        if (next.operation?.id === importOperation.current && next.operation.phase === 'done') closeImport();
        importOperation.current = undefined;
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (mutation) setActionError({ kind: mutation, detail: String(cause) });
      else setLoadError(String(cause));
    } finally {
      if (request.current?.controller === controller) {
        request.current = null;
        if (mutation) setPending(undefined);
      }
    }
  }, [closeImport]);

  useEffect(() => {
    const poll = () => {
      if (document.visibilityState === 'visible') void run(fetchAIProviderProxy);
    };
    poll();
    const timer = window.setInterval(poll, active ? 700 : 3500);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [run, active]);

  useEffect(() => () => {
    request.current?.controller.abort();
    request.current = null;
  }, []);

  const act = (action: ProxyAction) => void run(signal => startProxyOperation(action, signal), action.kind);
  const installed = Boolean(status?.version);
  const hasNodes = status?.subscriptions.some(subscription => subscription.nodes.length > 0);
  const canStart = status && status.source !== 'warp' && status.status !== 'ready' &&
    installed && status.node_name && !status.selection_outdated;
  const canDelete = !pending && (!active || operation?.kind === 'test' || operation?.kind === 'refresh');
  const progressOperation = !pending || pending === 'warp-cancel-download' || (pending === 'delete' && active)
    ? operation : undefined;
  const warp = status?.warp;
  const warpErrors = new Set([
    warp?.error,
    warp && operation?.kind.startsWith('warp-') ? operation.error : undefined,
    warp && actionError?.kind.startsWith('warp-') ? actionError.detail : undefined,
  ].filter((detail): detail is string => Boolean(detail)));
  const errors = new Set([loadError, status?.error, operation?.error, actionError?.detail]
    .filter((detail): detail is string => Boolean(detail && !warpErrors.has(detail))));
  const formErrors = new Set([
    operation?.kind === 'add' && operation.error, actionError?.kind === 'add' && actionError.detail,
  ].filter((detail): detail is string => Boolean(detail)));
  if (showForm) for (const detail of formErrors) errors.delete(detail);
  const dialogTitle = dialog && t(dialog.kind === 'details' ? 'testError' : dialog.kind === 'delete' ?
    'deleteSubscription' : dialog.kind === 'warp-uninstall' ? 'warp.uninstall' :
      dialog.kind === 'warp-logout' ? 'warp.logout' : 'uninstall');
  const progress = (progressOperation || pending) && <ProxyOperationStatus operation={progressOperation} pending={pending}
    onCancel={id => void run(signal => cancelProxyDownload(id, signal), 'warp-cancel-download')} />;

  return (
    <div className="ai-provider-proxy-settings">
      {busy && progress}
      <div className="ai-provider-proxy-overview">
        <section className="ai-provider-proxy-card">
          <div className="ai-provider-proxy-card-header">
            <ProxyCardHeading title={status?.source === 'warp' ? t('binding') : 'Mihomo'}
              status={status && t('status.' + status.status)} tone={status && coreTone[status.status]}
              version={status?.source === 'warp' && status.version ? `Mihomo ${status.version}` : status?.version}
              icon={<TimerIcon name="graph" />} />
            {status && (
              <div className="ai-provider-proxy-actions">
                {status.enabled ? (
                  <button type="button" disabled={busy} onClick={() => act({ kind: 'stop' })}>{t('stop')}</button>
                ) : !installed || canStart ? (
                  <button type="button" className="ai-provider-proxy-primary" disabled={busy}
                    onClick={() => act({ kind: installed ? 'start' : 'install' })}>{t(installed ? 'start' : 'install')}</button>
                ) : null}
                {(installed || status.enabled) && (
                  <ProxyActionsMenu name="Mihomo" disabled={busy}>
                    {status.enabled && canStart && <button type="button" onClick={() => act({ kind: 'start' })}>{t('start')}</button>}
                    {installed ? <>
                      {status.available_version && (
                        <button type="button" onClick={() => act({ kind: 'update' })}>
                          {t('update', { version: status.available_version })}
                        </button>
                      )}
                      <button type="button" onClick={() => act({ kind: 'check-update' })}>{t('checkUpdate')}</button>
                      <button type="button" data-destructive onClick={() => setDialog({ kind: 'uninstall' })}>{t('uninstall')}</button>
                    </> : (
                      <button type="button" onClick={() => act({ kind: 'install' })}>{t('install')}</button>
                    )}
                  </ProxyActionsMenu>
                )}
              </div>
            )}
          </div>
          {(status?.node_name || status?.address) && (
            <dl className="ai-provider-proxy-card-body ai-provider-proxy-facts">
              {status.node_name && <div><dt>{t('currentNode')}</dt><dd>{status.node_name}</dd></div>}
              {status.address && <div><dt>{t('address')}</dt><dd><code>{status.address}</code></dd></div>}
            </dl>
          )}
          {installed && status?.available_version && (
            <p className="ai-provider-proxy-update">{t('updateAvailable', { version: status.available_version })}</p>
          )}
          {status?.selection_outdated && <p className="ai-provider-proxy-warning">{t('selectionOutdated')}</p>}
          {[...errors].map(detail => (
            <pre className="ai-provider-proxy-error" key={detail} role="alert">{detail}</pre>
          ))}
          {!status && !loadError && <p className="ai-provider-proxy-muted" role="status">{t('loading')}</p>}
          {!status && loadError && (
            <div className="ai-provider-proxy-actions">
              <button type="button" onClick={() => void run(fetchAIProviderProxy)}>{t('retry')}</button>
            </div>
          )}
        </section>
        {warp && <WarpSettings warp={warp} active={status?.source === 'warp' && status.enabled}
          busy={busy} errors={warpErrors} onAction={act} onDialog={setDialog} />}
      </div>
      {!busy && progress}
      {status && (
        <section className="ai-provider-proxy-subscriptions">
          <div className="ai-provider-proxy-toolbar">
            <h3 className="settings-section-title">{t('subscriptions')}</h3>
            <div className="ai-provider-proxy-actions">
              <button type="button" className="ai-provider-proxy-primary"
                aria-expanded={showForm} aria-controls={formID} disabled={busy}
                onClick={() => showForm ? closeImport() : setShowForm(true)}>
                <TimerIcon name="plus" />{t('add')}
              </button>
              {status.subscriptions.length > 0 && (
                <ProxyActionsMenu name={t('subscriptions')} disabled={busy && !hasNodes}>
                  <button type="button" disabled={busy || !installed || !hasNodes} onClick={() => act({ kind: 'test' })}>
                    {t('testAll')}
                  </button>
                  <button type="button" disabled={busy} onClick={() => act({ kind: 'refresh' })}>
                    <span>{t('refreshAll')}</span><RefreshIcon />
                  </button>
                  <button type="button" aria-pressed={sortByDelay} disabled={!hasNodes} onClick={() => setSortByDelay(!sortByDelay)}>
                    {t('sort')}{sortByDelay && <TimerIcon name="check" />}
                  </button>
                </ProxyActionsMenu>
              )}
            </div>
          </div>
          <div id={formID} hidden={!showForm}>
            {showForm && (
              <form className="ai-provider-proxy-form" onSubmit={event => {
                event.preventDefault();
                if (!busy && name.trim() && url.trim()) act({ kind: 'add', name: name.trim(), url: url.trim() });
              }}>
                <label>{t('name')}
                  <input className="settings-input" autoFocus required maxLength={160} value={name} disabled={busy}
                    onChange={event => setName(event.target.value)} />
                </label>
                <label>{t('url')}
                  <input className="settings-input" type="password" autoComplete="off" required value={url} disabled={busy}
                    onChange={event => setURL(event.target.value)} />
                </label>
                <div className="ai-provider-proxy-actions">
                  <button type="button" disabled={adding} onClick={closeImport}>{t('common.cancel', { keyPrefix: '' })}</button>
                  <button type="submit" className="ai-provider-proxy-primary" disabled={busy || !name.trim() || !url.trim()}>
                    {adding ? t('adding') : t('import')}
                  </button>
                </div>
                {[...formErrors].map(detail => <pre className="ai-provider-proxy-error" role="alert" key={detail}>{detail}</pre>)}
              </form>
            )}
          </div>
          {!status.subscriptions.length && <p className="ai-provider-proxy-empty ai-provider-proxy-muted">{t('empty')}</p>}
          {status.subscriptions.map(subscription => (
            <SubscriptionGroup key={subscription.id} subscription={subscription} sortByDelay={sortByDelay}
              ready={status.status === 'ready' && status.source !== 'warp'} installed={installed} busy={busy} canDelete={canDelete}
              onAction={act} onDialog={setDialog} />
          ))}
        </section>
      )}
      {dialog && (
        <FormDialog compact busy={false}
          title={dialogTitle ?? ''}
          onClose={() => setDialog(undefined)}
          onSubmit={event => {
            event.preventDefault();
            if (dialog.kind === 'delete' && canDelete) {
              void run(signal => deleteProxySubscription(dialog.id, signal), 'delete');
            } else if (dialog.kind !== 'details' && dialog.kind !== 'delete' && !busy) {
              act({ kind: dialog.kind });
            } else {
              return;
            }
            setDialog(undefined);
          }}
          actions={<>
            <button type="button" className="timer-button" onClick={() => setDialog(undefined)}>
              {t(dialog.kind === 'details' ? 'common.close' : 'common.cancel', { keyPrefix: '' })}
            </button>
            {dialog.kind !== 'details' && (
              <button type="submit" className="timer-button timer-button-destructive"
                disabled={dialog.kind === 'delete' ? !canDelete : busy}>
                {dialogTitle}
              </button>
            )}
          </>}
        >
          {dialog.kind === 'details' ? (
            <pre className="ai-provider-proxy-detail">{dialog.error}</pre>
          ) : (
            <p className="form-dialog-message">
              {dialog.kind === 'delete' ? t('deleteConfirm', { name: dialog.name }) :
                t(dialog.kind === 'warp-uninstall' ? 'warp.uninstallConfirm' :
                  dialog.kind === 'warp-logout' ? 'warp.logoutConfirm' : 'uninstallConfirm')}
            </p>
          )}
        </FormDialog>
      )}
    </div>
  );
}

export function AIProviderProxyBindingControl({ aiProviderID, canWrite }: { aiProviderID: string; canWrite: boolean }) {
  const { t } = useTranslation(undefined, translation);
  const [binding, setBinding] = useState<AIProviderProxyBinding>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  const reload = useCallback(async (bound?: boolean) => {
    if (request.current && bound === undefined) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (bound !== undefined) setWorking(true);
    try {
      const saved = bound === undefined ? undefined : await saveProxyBinding(aiProviderID, bound, controller.signal);
      const result = await fetchProxyBinding(aiProviderID, controller.signal);
      if (!controller.signal.aborted) {
        setBinding(result);
        if (saved) setError(saved.warning ?? '');
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(String(cause));
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (bound !== undefined) setWorking(false);
      }
    }
  }, [aiProviderID]);

  useEffect(() => {
    void reload();
    const timer = window.setInterval(() => void reload(), 3500);
    return () => {
      window.clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [reload]);

  return (
    <div className="ai-provider-proxy-group">
      <div className="ai-provider-proxy-row">
        <div>
          <strong>{t('binding')}</strong>
          {binding && (
            <div className="ai-provider-proxy-muted">
              {t('status.' + binding.status)}
              {binding.node_name && ' · ' + binding.node_name}
            </div>
          )}
        </div>
        {binding && canWrite && (
          <div className="ai-provider-proxy-actions">
            <button type="button" disabled={working || (!binding.bound && binding.status !== 'ready')}
              onClick={() => void reload(!binding.bound)}>
              {t(binding.bound ? 'unbind' : 'bind')}
            </button>
          </div>
        )}
      </div>
      {binding?.bound && binding.address && (
        <pre className="ai-provider-proxy-values">{'http_proxy=' + binding.address + '\nhttps_proxy=' + binding.address}</pre>
      )}
      {binding?.bound && <p className="ai-provider-proxy-muted">{t('manual')}</p>}
      {binding?.bypass_all && <p role="status">{t('bypassAll')}</p>}
      {binding?.error && <pre className="ai-provider-proxy-error" role="alert">{binding.error}</pre>}
      {error && <pre className="ai-provider-proxy-error" role="alert">{error}</pre>}
    </div>
  );
}
