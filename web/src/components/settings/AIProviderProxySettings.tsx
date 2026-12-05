import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  cancelProxyDownload, deleteProxySubscription, fetchAIProviderProxy, fetchProxyBinding, saveProxyBinding, startProxyOperation,
} from '../../api/aiProviderProxy';
import type { AIProviderProxyBinding, AIProviderProxyStatus, ProxyAction, ProxyNode, ProxySubscription } from '../../api/aiProviderProxy';
import { formatBytes, formatCompactCapacity } from '../../utils/bytes';
import { TimerDialog } from '../TimerDialog';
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
        <span>{label}</span>
        {amount && <span>{amount}</span>}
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

  return (
    <section className="settings-section">
      <div className="ai-provider-proxy-row">
        <div className="ai-provider-proxy-core">
          <div className="ai-provider-proxy-core-heading">
            <h3 className="settings-section-title">Cloudflare WARP {warp.version}</h3>
            <span className="ai-provider-proxy-latency" data-tone={proxyConnected ? 'green' : 'neutral'}>
              {t('warp.' + connectionStatus)}
            </span>
          </div>
          {active && <p className="ai-provider-proxy-muted">{t('warp.active')}</p>}
          {warp.latency_ms !== undefined && <p className="ai-provider-proxy-muted">{t('delay', { ms: warp.latency_ms })}</p>}
        </div>
        <div className="ai-provider-proxy-actions">
          {canAuthorize ? (
            <button type="button" className="ai-provider-proxy-primary" disabled={busy}
              onClick={() => onAction({ kind: warp.version ? 'warp-authorize' : 'warp-authorize-install' })}>
              {t(!warp.version ? 'warp.authorizeAndInstall' :
                warp.manager_needs_update ? 'warp.updateManager' : 'warp.authorizeManager')}
            </button>
          ) : warp.version ? <>
            <button type="button" disabled={busy || !warp.manager} onClick={() => onAction({ kind: 'warp-update' })}>
              {t('warp.update')}
            </button>
            <button type="button" className="ai-provider-proxy-quiet" disabled={busy || !warp.manager}
              onClick={() => onDialog({ kind: 'warp-uninstall' })}>{t('warp.uninstall')}</button>
          </> : (
            <button type="button" disabled={busy || !warp.manager} onClick={() => onAction({ kind: 'warp-install' })}>
              {t('warp.install')}
            </button>
          )}
        </div>
      </div>
      {(!warp.manager || warp.manager_needs_update) && !canAuthorize && <div className="ai-provider-proxy-muted">
        <p>{t(warp.manager_needs_update ? 'warp.updateManagerManually' : 'warp.authorize')}</p>
        <pre className="ai-provider-proxy-values">{'sudo /bin/sh scripts/warp-manager.sh setup "$(id -un)"'}</pre>
      </div>}
      {[...errors].map(detail => <pre className="ai-provider-proxy-error" key={detail} role="alert">{detail}</pre>)}
      {warp.version && !warp.registered && <div className="ai-provider-proxy-form ai-provider-proxy-warp-form">
        <label className="ai-provider-proxy-warp-terms">
          <input type="checkbox" checked={accepted} disabled={busy} onChange={event => setAccepted(event.target.checked)} />
          {t('warp.accept')}
        </label>
        <div className="ai-provider-proxy-actions">
          <a href="https://www.cloudflare.com/application/terms/" target="_blank" rel="noreferrer">{t('warp.terms')}</a>
          <a href="https://www.cloudflare.com/application/privacypolicy/" target="_blank" rel="noreferrer">{t('warp.privacy')}</a>
        </div>
        <div className="ai-provider-proxy-actions">
          <button type="button" disabled={busy || !accepted} onClick={() => onAction({ kind: 'warp-register', accepted })}>
            {t('warp.register')}
          </button>
        </div>
        <label>{t('warp.team')}
          <input className="settings-input" autoComplete="off" maxLength={63} value={team} disabled={busy}
            onChange={event => setTeam(event.target.value)} />
        </label>
        <div className="ai-provider-proxy-actions">
          <button type="button" disabled={busy || !accepted || !team.trim()}
            onClick={() => onAction({ kind: 'warp-login', team: team.trim().toLowerCase(), accepted })}>
            {t('warp.login')}
          </button>
          {warp.login_url && <a href={warp.login_url} target="_blank" rel="noreferrer">{t('warp.openLogin')}</a>}
        </div>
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
      {warp.registered && <div className="ai-provider-proxy-form ai-provider-proxy-warp-form">
        <div className="ai-provider-proxy-muted">
          <div>{t('warp.scope')}</div>
          {!canConnect && <>
            <div>{t(managed ? 'warp.configureManaged' : 'warp.configureOnHost')}</div>
            {managed && <a href="https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/modes/#set-up-local-proxy-mode"
              target="_blank" rel="noreferrer">{t('warp.setupGuide')}</a>}
          </>}
          {canConnect && !proxyConnected && <div>{t('warp.connectFirst')}</div>}
        </div>
        <label>{t('warp.port')}
          <input className="settings-input" type="number" min={1} max={65535} inputMode="numeric"
            value={portValue} disabled={busy || !canConnect} readOnly={fixedPort !== undefined}
            onChange={event => setPort(event.target.value)} />
        </label>
        <div className="ai-provider-proxy-actions">
          {proxyConnected ? (
            <button type="button" disabled={busy} onClick={() => onAction({ kind: 'warp-disconnect' })}>
              {t('warp.disconnect')}
            </button>
          ) : (
            <button type="button" className="ai-provider-proxy-primary" disabled={busy || !canConnect || !validPort}
              onClick={() => proxyAction('warp-connect')}>
              {t('warp.connect')}
            </button>
          )}
          <button type="button" disabled={busy || !proxyConnected || !validPort}
            onClick={() => proxyAction('warp-test')}>{t('warp.test')}</button>
          <button type="button" className={proxyConnected ? 'ai-provider-proxy-primary' : undefined}
            disabled={busy || !proxyConnected || !validPort}
            onClick={() => proxyAction('warp-use')}>{t('warp.use')}</button>
          <button type="button" className="ai-provider-proxy-quiet" disabled={busy}
            onClick={() => onDialog({ kind: 'warp-logout' })}>{t('warp.logout')}</button>
        </div>
        {(active || proxyConnected) && <div className="ai-provider-proxy-muted">{t('warp.aiProviderBinding')}</div>}
      </div>}
    </section>
  );
}

function SubscriptionGroup({
  subscription, sortByDelay, ready, busy, canTest, canDelete, onAction, onDialog,
}: {
  subscription: ProxySubscription;
  sortByDelay: boolean;
  ready: boolean;
  busy: boolean;
  canTest: boolean;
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
      <div className="ai-provider-proxy-row ai-provider-proxy-subscription-header">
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
        <div className="ai-provider-proxy-actions">
          <button type="button" disabled={!canTest || nodes.length === 0}
            onClick={() => onAction({ kind: 'test', subscription_id: id })}>{t('testGroup')}</button>
          <button type="button" disabled={busy} onClick={() => onAction({ kind: 'refresh', subscription_id: id })}>
            {t('refresh')}
          </button>
          <button type="button" className="ai-provider-proxy-quiet" disabled={!canDelete}
            onClick={() => onDialog({ kind: 'delete', id, name })}>{t('deleteSubscription')}</button>
        </div>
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
                  <li key={node.id} className="ai-provider-proxy-row" data-selected={node.selected || undefined}>
                    <div className="ai-provider-proxy-node-name">
                      <strong>{node.name}</strong>
                      <div className="ai-provider-proxy-muted">
                        {node.protocol}
                        {node.selected && !current && <span className="ai-provider-proxy-selected"> · {t('selected')}</span>}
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
                      <div className="ai-provider-proxy-actions">
                        <button type="button" disabled={!canTest} onClick={() => onAction({ kind: 'test', node_id: node.id })}>
                          {t('test')}
                        </button>
                        {current ? <span className="ai-provider-proxy-current">{t('inUse')}</span> : (
                          <button type="button" disabled={!canTest} onClick={() => onAction({ kind: 'select', node_id: node.id })}>
                            {t('select')}
                          </button>
                        )}
                      </div>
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
  const canTest = installed && !busy;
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

  return (
    <div className="ai-provider-proxy-settings">
      {(progressOperation || pending) && <ProxyOperationStatus operation={progressOperation} pending={pending}
        onCancel={id => void run(signal => cancelProxyDownload(id, signal), 'warp-cancel-download')} />}
      <section className="settings-section">
        <div className="ai-provider-proxy-row">
          <div className="ai-provider-proxy-core">
            <div className="ai-provider-proxy-core-heading">
              <h3 className="settings-section-title">{status?.source === 'warp' ? t('binding') : 'Mihomo ' + (status?.version ?? '')}</h3>
              {status && (
                <span className="ai-provider-proxy-latency" data-tone={coreTone[status.status]}>
                  {t('status.' + status.status)}
                </span>
              )}
            </div>
            {status && (
              <div className="ai-provider-proxy-core-connection ai-provider-proxy-muted">
                {status.node_name && <span>{t('currentNode', { name: status.node_name })}</span>}
                {status.address && <code>{status.address}</code>}
              </div>
            )}
          </div>
          {status && (
            <div className="ai-provider-proxy-actions">
              {status.enabled && (
                <button type="button" disabled={busy} onClick={() => act({ kind: 'stop' })}>{t('stop')}</button>
              )}
              {status.source !== 'warp' && status.status !== 'ready' && installed && status.node_name && !status.selection_outdated && (
                <button type="button" className="ai-provider-proxy-primary" disabled={busy} onClick={() => act({ kind: 'start' })}>
                  {t('start')}
                </button>
              )}
              {installed ? <>
                <button type="button" disabled={busy} onClick={() => act({ kind: 'check-update' })}>{t('checkUpdate')}</button>
                {status.available_version && (
                  <button type="button" disabled={busy} onClick={() => act({ kind: 'update' })}>
                    {t('update', { version: status.available_version })}
                  </button>
                )}
                <button type="button" className="ai-provider-proxy-quiet" disabled={busy} onClick={() => setDialog({ kind: 'uninstall' })}>
                  {t('uninstall')}
                </button>
              </> : (
                <button type="button" className="ai-provider-proxy-primary" disabled={busy} onClick={() => act({ kind: 'install' })}>
                  {t('install')}
                </button>
              )}
            </div>
          )}
        </div>
        {status?.selection_outdated && <p className="ai-provider-proxy-warning">{t('selectionOutdated')}</p>}
        {[...errors].map(detail => (
          <pre className="ai-provider-proxy-error" key={detail} role="alert">{detail}</pre>
        ))}
        {!status && !loadError && <p role="status">{t('loading')}</p>}
        {!status && loadError && (
          <div className="ai-provider-proxy-actions">
            <button type="button" onClick={() => void run(fetchAIProviderProxy)}>{t('retry')}</button>
          </div>
        )}
      </section>
      {warp && <WarpSettings warp={warp} active={status?.source === 'warp' && status.enabled}
        busy={busy} errors={warpErrors} onAction={act} onDialog={setDialog} />}
      {status && (
        <section className="settings-section">
          <div className="ai-provider-proxy-row">
            <h3 className="settings-section-title">{t('subscriptions')}</h3>
            <div className="ai-provider-proxy-actions">
              <button type="button" className={hasNodes ? 'ai-provider-proxy-primary' : undefined} disabled={!canTest || !hasNodes}
                onClick={() => act({ kind: 'test' })}>
                {t('testAll')}
              </button>
              <button type="button" className={!status.subscriptions.length ? 'ai-provider-proxy-primary' : undefined}
                aria-expanded={showForm} aria-controls={formID} disabled={busy}
                onClick={() => showForm ? closeImport() : setShowForm(true)}>{t('add')}</button>
              <button type="button" disabled={busy || !status.subscriptions.length} onClick={() => act({ kind: 'refresh' })}>
                {t('refreshAll')}
              </button>
              <button type="button" aria-pressed={sortByDelay} disabled={!hasNodes} onClick={() => setSortByDelay(!sortByDelay)}>
                {t('sort')}
              </button>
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
          {!status.subscriptions.length && <p className="ai-provider-proxy-muted">{t('empty')}</p>}
          {status.subscriptions.map(subscription => (
            <SubscriptionGroup key={subscription.id} subscription={subscription} sortByDelay={sortByDelay}
              ready={status.status === 'ready' && status.source !== 'warp'} busy={busy} canTest={canTest} canDelete={canDelete}
              onAction={act} onDialog={setDialog} />
          ))}
        </section>
      )}
      {dialog && (
        <TimerDialog compact busy={false}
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
            <p className="timer-dialog-message">
              {dialog.kind === 'delete' ? t('deleteConfirm', { name: dialog.name }) :
                t(dialog.kind === 'warp-uninstall' ? 'warp.uninstallConfirm' :
                  dialog.kind === 'warp-logout' ? 'warp.logoutConfirm' : 'uninstallConfirm')}
            </p>
          )}
        </TimerDialog>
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
