import { migrateJobCreateIntents } from './jobCreateIntent';

export function migratedAgentID(id: string): string {
  return id.startsWith('ws-') ? `agent-${id.slice(3)}` : id;
}

const legacySelectionKeys = {
  last_used_workspace_id: 'last_used_agent_id',
  home_filter_workspace_id: 'home_filter_agent_id',
};

export function migrateAgentStorage(): void {
  try {
    const storage = window.localStorage;
    const marker = 'quartet:agent-migration-v1';
    if (storage.getItem(marker)) return;
    for (const [oldKey, key] of Object.entries(legacySelectionKeys)) {
      const saved = storage.getItem(oldKey);
      if (saved !== null && storage.getItem(key) === null) storage.setItem(key, migratedAgentID(saved));
    }
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '');
    for (const oldKey of keys) {
      const match = /^(workspace_|workspacePrefs_|quartet:sent_history:|quartet:last_conversation_job:[^:]+:|quartet:composer_draft:home:[^:]+:)([^:]+)$/.exec(oldKey);
      if (!match) continue;
      const [, prefix, oldId] = match;
      const id = migratedAgentID(oldId);
      const key = `${prefix.replace(/^workspace/, 'agent')}${id}`;
      if (key === oldKey || storage.getItem(key) !== null) continue;
      const raw = storage.getItem(oldKey);
      if (raw === null) continue;
      if (prefix === 'workspace_') {
        let agent: { id?: string; avatarUrl?: string } | null;
        try { agent = JSON.parse(raw); } catch { continue; }
        if (agent?.id !== oldId) continue;
        agent.id = id;
        agent.avatarUrl = agent.avatarUrl?.replace(`/api/v1/agent/${oldId}/`, `/api/v1/agent/${id}/`);
        storage.setItem(key, JSON.stringify(agent));
      } else {
        storage.setItem(key, raw);
      }
    }
    migrateJobCreateIntents(migratedAgentID);
    storage.setItem(marker, '1');
  } catch {
    // Retry migration on the next page load if storage is unavailable.
  }
}
