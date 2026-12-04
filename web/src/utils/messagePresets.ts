export interface MessagePreset {
  id: string;
  name?: string;
  content: string;
}

export interface MessagePresetConfig {
  schemaVersion: number;
  workspaceId?: string;
  workspaceTitle?: string;
  workspaceWorkdir?: string;
  messages: MessagePreset[];
}

export interface MessagePresetScopeResponse {
  code: number;
  revision: string;
  config: MessagePresetConfig;
}

export interface MessagePresetLoadError {
  scope: string;
  file: string;
  error: string;
}

export interface EffectiveMessagePresetsResponse {
  code: number;
  workspaceId: string;
  project: MessagePreset[];
  global: MessagePreset[];
  errors?: MessagePresetLoadError[];
}

export interface OrphanMessagePreset {
  revision: string;
  config: MessagePresetConfig;
}

export const MESSAGE_PRESETS_CHANGED_EVENT = 'quartet:message-presets-changed';
export const MESSAGE_PRESETS_REFRESH_MS = 60_000;

interface MessagePresetSnapshot {
  project: MessagePreset[];
  global: MessagePreset[];
  errors: MessagePresetLoadError[];
  loading: boolean;
}

interface MessagePresetCacheEntry {
  snapshot: MessagePresetSnapshot;
  refreshAfter: number;
  request?: AbortController;
}

const emptySnapshot: MessagePresetSnapshot = { project: [], global: [], errors: [], loading: false };
const loadingSnapshot: MessagePresetSnapshot = { ...emptySnapshot, loading: true };
const cache = new Map<string, MessagePresetCacheEntry>();
const listeners = new Set<() => void>();

function notifyMessagePresets() {
  for (const listener of listeners) listener();
}

export function subscribeToMessagePresets(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getMessagePresetSnapshot(workspaceId?: string): MessagePresetSnapshot {
  return workspaceId ? cache.get(workspaceId)?.snapshot ?? loadingSnapshot : emptySnapshot;
}

export function clearMessagePresetsCache() {
  for (const entry of cache.values()) entry.request?.abort();
  cache.clear();
  notifyMessagePresets();
}

export async function responseError(response: Response): Promise<string> {
  const text = await response.text().catch((error) => String(error));
  if (!text) return `HTTP ${response.status} ${response.statusText}`;
  try {
    const parsed = JSON.parse(text) as { msg?: string; error?: string };
    return parsed.msg || parsed.error || text;
  } catch {
    return text;
  }
}

export async function refreshMessagePresets(workspaceId: string): Promise<void> {
  const now = Date.now();
  const entry = cache.get(workspaceId) ?? { snapshot: loadingSnapshot, refreshAfter: 0 };
  if (entry.request || now < entry.refreshAfter) return;

  const request = new AbortController();
  entry.request = request;
  cache.set(workspaceId, entry);
  const path = `/api/v1/config/message-presets/effective?workspaceId=${encodeURIComponent(workspaceId)}`;

  try {
    const response = await fetch(path, { cache: 'no-store', signal: request.signal });
    if (!response.ok) {
      const body = await response.text().catch((error) => String(error));
      if (request.signal.aborted) return;
      if ([401, 403, 404].includes(response.status)) entry.snapshot = emptySnapshot;
      throw new Error(`GET ${response.url || path}\nHTTP ${response.status} ${response.statusText}\n\n${body}`);
    }

    const body = await response.json() as EffectiveMessagePresetsResponse;
    if (request.signal.aborted) return;
    const errors = body.errors ?? [];
    entry.snapshot = {
      project: errors.some((error) => error.scope === 'project') ? entry.snapshot.project : body.project ?? [],
      global: errors.some((error) => error.scope === 'global') ? entry.snapshot.global : body.global ?? [],
      errors,
      loading: false,
    };
    entry.refreshAfter = errors.length === 0 ? now + MESSAGE_PRESETS_REFRESH_MS : 0;
  } catch (error) {
    if (request.signal.aborted) return;
    entry.snapshot = {
      ...entry.snapshot,
      errors: [{ scope: 'effective', file: '', error: error instanceof Error ? error.message : String(error) }],
      loading: false,
    };
    entry.refreshAfter = 0;
  } finally {
    if (!request.signal.aborted) {
      entry.request = undefined;
      notifyMessagePresets();
    }
  }
}

export function dispatchMessagePresetsChanged(workspaceId?: string) {
  for (const [id, entry] of cache) {
    if (workspaceId && id !== workspaceId) continue;
    entry.request?.abort();
    entry.request = undefined;
    entry.refreshAfter = 0;
  }
  window.dispatchEvent(new CustomEvent(MESSAGE_PRESETS_CHANGED_EVENT, { detail: { workspaceId } }));
}
