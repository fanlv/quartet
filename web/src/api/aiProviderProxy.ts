import { readAPIResponse } from './response';

export interface AIProviderProxySummary {
  status: 'uninstalled' | 'disabled' | 'starting' | 'ready' | 'maintenance' | 'error';
  enabled: boolean;
  source?: 'warp';
  address?: string;
  node_name?: string;
  error?: string;
}

export interface AIProviderProxyBinding extends AIProviderProxySummary {
  bound: boolean;
  bypass_all: boolean;
}

export interface ProxyNode {
  id: string;
  name: string;
  protocol: string;
  selected: boolean;
  test?: { delay_ms: number; error?: string; at: string };
}

export interface ProxySubscription {
  id: string;
  name: string;
  updated_at: string;
  quota?: {
    remaining_bytes: number;
    total_bytes: number;
    expires_at?: number;
    updated_at: string;
  };
  nodes: ProxyNode[];
  changes: { added: number; updated: number; removed: number };
  issues?: string[];
  error?: string;
}

export interface AIProviderProxyStatus extends AIProviderProxySummary {
  version?: string;
  available_version?: string;
  selection_outdated: boolean;
  subscriptions: ProxySubscription[];
  operation?: {
    id: string; kind: string; phase: string; completed: number; total: number;
    can_cancel?: boolean; cancelled?: boolean; error?: string;
  };
  warp?: {
    port: number;
    manager: boolean;
    manager_needs_update?: boolean;
    can_authorize?: boolean;
    version?: string;
    registered: boolean;
    connected: boolean;
    local_proxy: boolean;
    local_proxy_port?: number;
    account?: string;
    login_pending?: boolean;
    login_url?: string;
    latency_ms?: number;
    error?: string;
  };
}

export interface ProxyAction {
  kind: 'install' | 'check-update' | 'update' | 'uninstall' | 'add' | 'refresh' | 'test' | 'select' | 'start' | 'stop'
    | 'warp-authorize' | 'warp-authorize-install' | 'warp-install' | 'warp-update' | 'warp-uninstall'
    | 'warp-register' | 'warp-login' | 'warp-login-complete'
    | 'warp-logout' | 'warp-connect' | 'warp-disconnect' | 'warp-test' | 'warp-use';
  name?: string;
  url?: string;
  subscription_id?: string;
  node_id?: string;
  warp_port?: number;
  team?: string;
  accepted?: boolean;
}

const systemProxyPath = '/api/v1/system/ai-provider-proxy';
const bindingPath = (aiProviderID: string) => '/api/v1/config/settings/ai-provider/' + encodeURIComponent(aiProviderID) + '/proxy';

export async function fetchAIProviderProxy(signal: AbortSignal) {
  return readAPIResponse<AIProviderProxyStatus>(await fetch(systemProxyPath, { signal, cache: 'no-cache' }));
}

export async function startProxyOperation(action: ProxyAction, signal: AbortSignal) {
  return readAPIResponse<AIProviderProxyStatus>(await fetch(systemProxyPath + '/operations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), signal,
  }));
}

export async function cancelProxyDownload(id: string, signal: AbortSignal) {
  return readAPIResponse<AIProviderProxyStatus>(await fetch(systemProxyPath + '/operations/' + encodeURIComponent(id) + '/cancel', {
    method: 'POST', signal,
  }));
}

export async function deleteProxySubscription(id: string, signal: AbortSignal) {
  return readAPIResponse<AIProviderProxyStatus>(await fetch(systemProxyPath + '/subscriptions/' + encodeURIComponent(id), {
    method: 'DELETE', signal,
  }));
}

export async function fetchProxyBinding(aiProviderID: string, signal: AbortSignal) {
  return readAPIResponse<AIProviderProxyBinding>(await fetch(bindingPath(aiProviderID), { signal, cache: 'no-store' }));
}

export async function saveProxyBinding(aiProviderID: string, bound: boolean, signal: AbortSignal) {
  return readAPIResponse<{ warning?: string }>(await fetch(bindingPath(aiProviderID), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bound }), signal,
  }));
}
