// Agent-level helpers shared across components. Kept deliberately small.
//
// - Color strip: stored on the backend as a random hex (#rrggbb) assigned at
//   creation time (and backfilled for legacy records on first load). The
//   frontend reads it from the agent record; only when a caller has nothing
//   but an id do we fall back to a stable hash-derived hue so the UI still
//   renders something reasonable.
// - The server marks the selected main Agent in its list responses.
//   model.
// - Per-agent preferences (default AI Provider / model): stored on the backend.
//   A localStorage fallback is kept only long enough to migrate older Web data.

export function findMainAgent<T extends { isMain?: boolean }>(agents: readonly T[]): T | undefined {
  return agents.find(agent => agent.isMain === true);
}

// djb2 hash — stable across sessions and browsers. Good enough for picking a
// hue in HSL space when no server-assigned color is available.
function djb2(str: string): number {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

// Prefer the server-assigned color; fall back to a stable hash-derived HSL for
// callers that only have an id. Accepts either a agent-like object or a
// bare id string so the one helper covers every caller.
export function agentColor(
  input: { id?: string | null; color?: string | null } | string | null | undefined,
): string {
  if (!input) return '#cbd5e1';
  if (typeof input === 'string') {
    const cached = colorRegistry.get(input);
    if (cached) return cached;
    return hashColor(input);
  }
  if (input.color) return input.color;
  if (input.id) {
    const cached = colorRegistry.get(input.id);
    if (cached) return cached;
  }
  return hashColor(input.id);
}

// Module-level id → color cache populated whenever the caller fetches a
// agent list. Lets places that only have a agentId (job rows, footer
// tag) render the same server-assigned color as the settings page without
// having to thread the full record through every component.
const colorRegistry = new Map<string, string>();

export function registerAgentColors(
  items: Array<{
    id?: string | null;
    color?: string | null;
    defaultAIProvider?: string | null;
    defaultModel?: string | null;
    defaultThoughtLevel?: string | null;

  }> | undefined | null,
) {
  if (!items) return;
  for (const w of items) {
    if (!w?.id) continue;
    if (w.color) colorRegistry.set(w.id, w.color);
    const supportsSharedPrefs = Object.prototype.hasOwnProperty.call(w, 'defaultAIProvider')
      || Object.prototype.hasOwnProperty.call(w, 'defaultModel');
    if (supportsSharedPrefs) {
      serverPrefsRegistry.set(w.id, {
        defaultAIProvider: w.defaultAIProvider || undefined,
        defaultModel: w.defaultModel || undefined,
        defaultThoughtLevel: w.defaultThoughtLevel || undefined,

      });
    }
  }
}

function hashColor(id: string | undefined | null): string {
  if (!id) return '#cbd5e1';
  const hue = djb2(id) % 360;
  return hslToHex(hue, 70, 55);
}

function hslToHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const v = l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return Math.round(255 * v)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

// Per-agent preferences shared by Web and native clients.
export interface AgentPrefs {
  defaultAIProvider?: string;
  defaultModel?: string;
  defaultThoughtLevel?: string;

}

export function validAgentDefaultModel(
  modelId: string | undefined,
  availableModels: Array<{ modelId: string }> | undefined,
): string | undefined {
  if (!modelId) return undefined;
  return availableModels?.some((model) => model.modelId === modelId) ? modelId : undefined;
}

const serverPrefsRegistry = new Map<string, AgentPrefs>();
export const LAST_AI_PROVIDER_TYPE_KEY = 'last_ai_provider_type';

export function loadLastAIProviderType(): string | null {
  const current = localStorage.getItem(LAST_AI_PROVIDER_TYPE_KEY);
  if (current !== null) return current;
  const legacy = localStorage.getItem('last_agent_type');
  if (legacy !== null) {
    localStorage.setItem(LAST_AI_PROVIDER_TYPE_KEY, legacy);
    localStorage.removeItem('last_agent_type');
  }
  return legacy;
}

function prefsKey(wsId: string): string {
  return `agentPrefs_${wsId}`;
}

export function loadAgentPrefs(wsId: string | undefined | null): AgentPrefs {
  if (!wsId) return {};
  const serverPrefs = serverPrefsRegistry.get(wsId);
  if (serverPrefsRegistry.has(wsId)) return serverPrefs || {};
  try {
    const raw = localStorage.getItem(prefsKey(wsId));
    if (!raw) return {};
    const obj = JSON.parse(raw);
    const aiProvider = obj.defaultAIProvider ?? obj.defaultAgent;
    return {
      defaultAIProvider: typeof aiProvider === 'string' ? aiProvider : undefined,
      defaultModel: typeof obj.defaultModel === 'string' ? obj.defaultModel : undefined,
    };
  } catch {
    return {};
  }
}

export function saveAgentPrefs(wsId: string, prefs: AgentPrefs) {
  if (!wsId) return;
  const clean: AgentPrefs = {};
  if (prefs.defaultAIProvider) clean.defaultAIProvider = prefs.defaultAIProvider;
  if (prefs.defaultModel) clean.defaultModel = prefs.defaultModel;
  if (Object.keys(clean).length === 0) {
    localStorage.removeItem(prefsKey(wsId));
  } else {
    localStorage.setItem(prefsKey(wsId), JSON.stringify(clean));
  }
}

// Snapshot matching keys before deleting them. Removing entries while walking
// localStorage by index shifts later entries and can otherwise skip adjacent
// agent preference records.
export function clearDeletedAIProviderLocalPreferences(aiProviderId: string) {
  if (loadLastAIProviderType() === aiProviderId) {
    localStorage.removeItem(LAST_AI_PROVIDER_TYPE_KEY);
  }
  const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => !!key?.startsWith('agentPrefs_'));
  for (const key of keys) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || '{}') as { defaultAIProvider?: string; defaultAgent?: string; defaultModel?: string };
      if ((value.defaultAIProvider ?? value.defaultAgent) !== aiProviderId) continue;
      delete value.defaultAIProvider;
      delete value.defaultAgent;
      delete value.defaultModel;
      if (Object.keys(value).length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      localStorage.removeItem(key);
    }
  }
}

export function registerAgentPrefs(wsId: string, prefs: AgentPrefs) {
  if (!wsId) return;
  serverPrefsRegistry.set(wsId, {
    defaultAIProvider: prefs.defaultAIProvider || undefined,
    defaultModel: prefs.defaultModel || undefined,
    defaultThoughtLevel: prefs.defaultThoughtLevel || undefined,

  });
}

// Move a legacy browser-local preference into the versioned agent patch
// endpoint. The server wins when it already has a shared value. Failed writes
// keep localStorage intact so a later page load can retry without losing data.
export async function migrateAgentPrefsToServer(
  wsId: string,
  resolveAIProvider?: (value: string) => string | undefined,
  modelBelongsToAIProvider?: (aiProviderId: string, modelId: string) => boolean,
): Promise<AgentPrefs> {
  if (!wsId) return {};
  let local: AgentPrefs = {};
  try {
    const raw = localStorage.getItem(prefsKey(wsId));
    if (raw) {
      const value = JSON.parse(raw);
      const aiProvider = value.defaultAIProvider ?? value.defaultAgent;
      const storedAIProvider = typeof aiProvider === 'string' ? aiProvider : undefined;
      const resolvedAIProvider = storedAIProvider && resolveAIProvider ? resolveAIProvider(storedAIProvider) : storedAIProvider;
      const storedModel = typeof value.defaultModel === 'string' ? value.defaultModel : undefined;
      local = resolvedAIProvider ? {
        defaultAIProvider: resolvedAIProvider,
        defaultModel: storedModel && (!modelBelongsToAIProvider || modelBelongsToAIProvider(resolvedAIProvider, storedModel))
          ? storedModel
          : undefined,
      } : {};
    }
  } catch { /* leave local empty */ }

  const res = await fetch(`/api/v1/agent/${encodeURIComponent(wsId)}`);
  if (!res.ok) return local;
  const agent = await res.json();
  const supportsSharedPrefs = Object.prototype.hasOwnProperty.call(agent, 'defaultAIProvider')
    || Object.prototype.hasOwnProperty.call(agent, 'defaultModel');
  if (!supportsSharedPrefs) return local;
  const sharedRaw: AgentPrefs = {
    defaultAIProvider: typeof agent?.defaultAIProvider === 'string' && agent.defaultAIProvider ? agent.defaultAIProvider : undefined,
    defaultModel: typeof agent?.defaultModel === 'string' && agent.defaultModel ? agent.defaultModel : undefined,
    defaultThoughtLevel: typeof agent.defaultThoughtLevel === 'string' ? agent.defaultThoughtLevel : undefined,

  };
  if (sharedRaw.defaultAIProvider || sharedRaw.defaultModel || sharedRaw.defaultThoughtLevel) {
    registerAgentPrefs(wsId, sharedRaw);
    try { localStorage.removeItem(prefsKey(wsId)); } catch { /* ignore */ }
    return sharedRaw;
  }
  if (!local.defaultAIProvider && !local.defaultModel) {
    registerAgentPrefs(wsId, sharedRaw);
    try { localStorage.removeItem(prefsKey(wsId)); } catch { /* ignore */ }
    return sharedRaw;
  }

  const update = await fetch(`/api/v1/agent/${encodeURIComponent(wsId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedVersion: agent.version,
      defaultAIProvider: local.defaultAIProvider || '',
      defaultModel: local.defaultModel || '',
    }),
  });
  if (!update.ok) return local;
  const saved = await update.json();
  if (!Object.prototype.hasOwnProperty.call(saved, 'defaultAIProvider')
    && !Object.prototype.hasOwnProperty.call(saved, 'defaultModel')) {
    return local;
  }
  const migrated = {
    defaultAIProvider: saved?.defaultAIProvider || local.defaultAIProvider,
    defaultModel: saved?.defaultModel || local.defaultModel,
    defaultThoughtLevel: saved?.defaultThoughtLevel || undefined,

  };
  registerAgentPrefs(wsId, migrated);
  try { localStorage.removeItem(prefsKey(wsId)); } catch { /* ignore */ }
  return migrated;
}

// Session key: track the most recently used agent so first-open can
// restore it. Keyed per agent so multi-agent switching in one session
// keeps all entries.
export const LAST_AGENT_STORAGE_KEY = 'last_used_agent_id';

export function getLastUsedAgentId(): string | undefined {
  try {
    const v = localStorage.getItem(LAST_AGENT_STORAGE_KEY);
    return v || undefined;
  } catch {
    return undefined;
  }
}

export function setLastUsedAgentId(wsId: string) {
  try {
    localStorage.setItem(LAST_AGENT_STORAGE_KEY, wsId);
  } catch {
    /* ignore */
  }
}

function lastConversationJobKey(userId: string, agentId: string): string {
  return `quartet:last_conversation_job:${encodeURIComponent(userId)}:${encodeURIComponent(agentId)}`;
}

export function getLastConversationJobId(userId: string, agentId: string): string | undefined {
  try {
    return localStorage.getItem(lastConversationJobKey(userId, agentId)) || undefined;
  } catch {
    return undefined;
  }
}

export function rememberConversationJob(userId: string, agentId: string, jobId: string): void {
  try {
    localStorage.setItem(lastConversationJobKey(userId, agentId), jobId);
  } catch {
    /* ignore */
  }
}

export function forgetConversationJob(userId: string, agentId: string, jobId: string): void {
  try {
    const key = lastConversationJobKey(userId, agentId);
    if (localStorage.getItem(key) === jobId) localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}
