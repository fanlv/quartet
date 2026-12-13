import type { AgentSummary } from '../types';

export async function fetchAgentList(signal?: AbortSignal): Promise<AgentSummary[]> {
  const response = await fetch('/api/v1/agent/list', { signal });
  if (!response.ok) {
    throw new Error(`GET /api/v1/agent/list returned HTTP ${response.status}\n${await response.text()}`);
  }
  const data = await response.json() as { agents: AgentSummary[] };
  return data.agents;
}
