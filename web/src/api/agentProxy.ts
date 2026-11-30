import { readAPIResponse } from './response';

export interface AgentProxySummary {
  status: 'uninstalled' | 'disabled' | 'starting' | 'ready' | 'maintenance' | 'error';
  enabled: boolean;
  address?: string;
  node_name?: string;
  error?: string;
}

export interface AgentProxyBinding extends AgentProxySummary {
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
  nodes: ProxyNode[];
  changes: { added: number; updated: number; removed: number };
  issues?: string[];
  error?: string;
}

export interface AgentProxyStatus extends AgentProxySummary {
  version?: string;
  available_version?: string;
  selection_outdated: boolean;
  subscriptions: ProxySubscription[];
  operation?: { id: string; kind: string; phase: string; completed: number; total: number; error?: string };
}

export interface ProxyAction {
  kind: 'install' | 'check-update' | 'update' | 'uninstall' | 'add' | 'refresh' | 'test' | 'select' | 'start' | 'stop';
  name?: string;
  url?: string;
  subscription_id?: string;
  node_id?: string;
}

const systemProxyPath = '/api/v1/system/agent-proxy';
const bindingPath = (agentID: string) => '/api/v1/config/settings/agent/' + encodeURIComponent(agentID) + '/proxy';

export async function fetchAgentProxy(signal: AbortSignal) {
  return readAPIResponse<AgentProxyStatus>(await fetch(systemProxyPath, { signal, cache: 'no-cache' }));
}

export async function startProxyOperation(action: ProxyAction, signal: AbortSignal) {
  return readAPIResponse<AgentProxyStatus>(await fetch(systemProxyPath + '/operations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), signal,
  }));
}

export async function deleteProxySubscription(id: string, signal: AbortSignal) {
  return readAPIResponse<AgentProxyStatus>(await fetch(systemProxyPath + '/subscriptions/' + encodeURIComponent(id), {
    method: 'DELETE', signal,
  }));
}

export async function fetchProxyBinding(agentID: string, signal: AbortSignal) {
  return readAPIResponse<AgentProxyBinding>(await fetch(bindingPath(agentID), { signal, cache: 'no-store' }));
}

export async function saveProxyBinding(agentID: string, bound: boolean, signal: AbortSignal) {
  return readAPIResponse<{ warning?: string }>(await fetch(bindingPath(agentID), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bound }), signal,
  }));
}
