import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteProxySubscription, fetchAgentProxy, fetchProxyBinding, saveProxyBinding, startProxyOperation,
} from '../../api/agentProxy';
import type { AgentProxyBinding, AgentProxyStatus, ProxyAction, ProxyNode, ProxySubscription } from '../../api/agentProxy';
import './AgentProxySettings.css';

const translation = { keyPrefix: 'settings.proxy' };

function delay(node: ProxyNode) {
  return node.test && !node.test.error ? node.test.delay_ms : Number.MAX_SAFE_INTEGER;
}

export function AgentProxySettings() {
  const { t, i18n } = useTranslation(undefined, translation);
  const [status, setStatus] = useState<AgentProxyStatus>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [url, setURL] = useState('');
  const [sort, setSort] = useState(false);
  const request = useRef<AbortController | null>(null);
  const operation = status?.operation;
  const active = Boolean(operation && operation.phase !== 'done' && operation.phase !== 'failed');
  const busy = working || active;

  const run = useCallback(async (
    load: (signal: AbortSignal) => Promise<AgentProxyStatus>, changed = false,
  ) => {
    if (request.current) {
      if (!changed) return false;
      request.current.abort();
    }
    const controller = new AbortController();
    request.current = controller;
    if (changed) {
      setWorking(true);
      setError('');
    }
    try {
      const next = await load(controller.signal);
      if (controller.signal.aborted) return false;
      setStatus(next);
      return true;
    } catch (cause) {
      if (!controller.signal.aborted) setError(String(cause));
      return false;
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (changed) setWorking(false);
      }
    }
  }, []);

  useEffect(() => {
    void run(fetchAgentProxy);
    const timer = window.setInterval(() => void run(fetchAgentProxy), active ? 700 : 3500);
    return () => window.clearInterval(timer);
  }, [run, active]);

  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, []);

  const act = (action: ProxyAction) => run(signal => startProxyOperation(action, signal), true);
  const installed = Boolean(status?.version);
  const canDelete = !working && (!active || operation?.kind === 'test' || operation?.kind === 'refresh');

  function subscriptionRow(subscription: ProxySubscription) {
    const nodes = sort ? [...subscription.nodes].sort((a, b) => delay(a) - delay(b)) : subscription.nodes;
    return (
      <section key={subscription.id} className="agent-proxy-group" aria-label={subscription.name}>
        <div className="agent-proxy-row">
          <div>
            <strong>{subscription.name}</strong>
            <div className="agent-proxy-muted">
              {new Date(subscription.updated_at).toLocaleString(i18n.language)}
              {' · '}{t('changes', subscription.changes)}
            </div>
          </div>
          <div className="agent-proxy-actions">
            <button type="button" disabled={busy} onClick={() => void act({ kind: 'refresh', subscription_id: subscription.id })}>
              {t('refresh')}
            </button>
            <button type="button" disabled={busy || !installed} onClick={() => void act({ kind: 'test', subscription_id: subscription.id })}>
              {t('testGroup')}
            </button>
            <button type="button" disabled={!canDelete} onClick={() => {
              if (window.confirm(t('deleteConfirm', { name: subscription.name }))) {
                void run(signal => deleteProxySubscription(subscription.id, signal), true);
              }
            }}>{t('deleteSubscription')}</button>
          </div>
        </div>
        {subscription.error && <pre className="agent-proxy-error" role="alert">{subscription.error}</pre>}
        {!!subscription.issues?.length && (
          <details className="agent-proxy-muted">
            <summary>{t('importIssues', { count: subscription.issues.length })}</summary>
            <pre>{subscription.issues.join('\n')}</pre>
          </details>
        )}
        <ul className="agent-proxy-nodes">
          {nodes.map(node => (
            <li key={node.id}>
              <div className="agent-proxy-row">
                <div>
                  <strong>{node.name}</strong>
                  <div className="agent-proxy-muted">
                    {node.protocol} · {node.test
                      ? node.test.error ? t('testFailed') : t('delay', { ms: node.test.delay_ms })
                      : t('untested')}
                    {node.selected && ' · ' + t('selected')}
                  </div>
                </div>
                <div className="agent-proxy-actions">
                  <button type="button" disabled={busy || !installed} onClick={() => void act({ kind: 'test', node_id: node.id })}>
                    {t('test')}
                  </button>
                  <button type="button" disabled={busy || !installed || (node.selected && status?.status === 'ready')}
                    onClick={() => void act({ kind: 'select', node_id: node.id })}>
                    {t('select')}
                  </button>
                </div>
              </div>
              {node.test?.error && (
                <details className="agent-proxy-muted">
                  <summary>{t('testError')}</summary>
                  <pre>{node.test.error}</pre>
                </details>
              )}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <div className="account-settings">
      <section className="settings-section">
        <div className="agent-proxy-row">
          <div>
            <h3 className="settings-section-title">Mihomo {status?.version}</h3>
            {status && (
              <div className="agent-proxy-muted">
                {t('status.' + status.status)}
                {status.node_name && ' · ' + status.node_name}
                {status.address && <> · <code>{status.address}</code></>}
              </div>
            )}
          </div>
          {status && (
            <div className="agent-proxy-actions">
              {installed ? <>
                <button type="button" disabled={busy} onClick={() => void act({ kind: 'check-update' })}>{t('checkUpdate')}</button>
                {status.available_version && (
                  <button type="button" disabled={busy} onClick={() => void act({ kind: 'update' })}>
                    {t('update', { version: status.available_version })}
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => {
                  if (window.confirm(t('uninstallConfirm'))) void act({ kind: 'uninstall' });
                }}>{t('uninstall')}</button>
              </> : (
                <button type="button" disabled={busy} onClick={() => void act({ kind: 'install' })}>{t('install')}</button>
              )}
              {status.enabled && (
                <button type="button" disabled={busy} onClick={() => void act({ kind: 'stop' })}>{t('stop')}</button>
              )}
              {status.status !== 'ready' && installed && status.node_name && !status.selection_outdated && (
                <button type="button" disabled={busy} onClick={() => void act({ kind: 'start' })}>{t('start')}</button>
              )}
            </div>
          )}
        </div>
        {operation && (
          <p role="status" className="agent-proxy-muted">
            {t('phase.' + operation.phase)}
            {operation.total > 0 && ' ' + operation.completed + '/' + operation.total}
          </p>
        )}
        {status?.selection_outdated && <p>{t('selectionOutdated')}</p>}
        {[...new Set([error, status?.error, operation?.error].filter(Boolean))].map(detail => (
          <pre className="agent-proxy-error" key={detail} role="alert">{detail}</pre>
        ))}
        {!status && !error && <p role="status">{t('loading')}</p>}
        {!status && error && <button type="button" onClick={() => void run(fetchAgentProxy, true)}>{t('retry')}</button>}
      </section>
      {status && (
        <section className="settings-section">
          <div className="agent-proxy-row">
            <h3 className="settings-section-title">{t('subscriptions')}</h3>
            <div className="agent-proxy-actions">
              <button type="button" disabled={busy} onClick={() => setShowForm(!showForm)}>{t('add')}</button>
              <button type="button" disabled={busy || !status.subscriptions.length} onClick={() => void act({ kind: 'refresh' })}>
                {t('refreshAll')}
              </button>
              <button type="button" disabled={busy || !installed || !status.subscriptions.length} onClick={() => void act({ kind: 'test' })}>
                {t('testAll')}
              </button>
              <button type="button" aria-pressed={sort} disabled={!status.subscriptions.length} onClick={() => setSort(!sort)}>
                {t('sort')}
              </button>
            </div>
          </div>
          {showForm && (
            <form className="agent-proxy-form" onSubmit={async event => {
              event.preventDefault();
              if (await act({ kind: 'add', name, url })) {
                setName('');
                setURL('');
                setShowForm(false);
              }
            }}>
              <label>{t('name')}
                <input className="settings-input" required maxLength={160} value={name} onChange={event => setName(event.target.value)} />
              </label>
              <label>{t('url')}
                <input className="settings-input" type="password" autoComplete="off" required
                  value={url} onChange={event => setURL(event.target.value)} />
              </label>
              <div className="agent-proxy-actions">
                <button type="submit" disabled={busy}>{t('import')}</button>
              </div>
            </form>
          )}
          {!status.subscriptions.length && <p className="agent-proxy-muted">{t('empty')}</p>}
          {status.subscriptions.map(subscriptionRow)}
        </section>
      )}
    </div>
  );
}

export function AgentProxyBindingControl({ agentID, canWrite }: { agentID: string; canWrite: boolean }) {
  const { t } = useTranslation(undefined, translation);
  const [binding, setBinding] = useState<AgentProxyBinding>();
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
      const saved = bound === undefined ? undefined : await saveProxyBinding(agentID, bound, controller.signal);
      const result = await fetchProxyBinding(agentID, controller.signal);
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
  }, [agentID]);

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
    <div className="agent-proxy-group">
      <div className="agent-proxy-row">
        <div>
          <strong>{t('binding')}</strong>
          {binding && (
            <div className="agent-proxy-muted">
              {t('status.' + binding.status)}
              {binding.node_name && ' · ' + binding.node_name}
            </div>
          )}
        </div>
        {binding && canWrite && (
          <div className="agent-proxy-actions">
            <button type="button" disabled={working || (!binding.bound && binding.status !== 'ready')}
              onClick={() => void reload(!binding.bound)}>
              {t(binding.bound ? 'unbind' : 'bind')}
            </button>
          </div>
        )}
      </div>
      {binding?.bound && binding.address && (
        <pre className="agent-proxy-values">{'http_proxy=' + binding.address + '\nhttps_proxy=' + binding.address}</pre>
      )}
      {binding?.bound && <p className="agent-proxy-muted">{t('manual')}</p>}
      {binding?.bypass_all && <p role="status">{t('bypassAll')}</p>}
      {binding?.error && <pre className="agent-proxy-error" role="alert">{binding.error}</pre>}
      {error && <pre className="agent-proxy-error" role="alert">{error}</pre>}
    </div>
  );
}
