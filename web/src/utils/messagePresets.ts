import type { AIProviderInfo } from '../types';
import { readCachedMessagePresets, writeCachedMessagePresets } from './messagePresetCache';

export interface MessagePreset {
  id: string;
  name?: string;
  content: string;
  aiProviderId?: string;
  modelId?: string;
  thoughtLevel?: string;
}

export function hasMessagePresetConfiguration(preset: MessagePreset): boolean {
  return Boolean(preset.aiProviderId || preset.modelId || preset.thoughtLevel);
}

export function findMessagePresetAIProvider(aiProviders: AIProviderInfo[], id: string): AIProviderInfo | undefined {
  return aiProviders.find(provider => provider.ai_provider_id === id || provider.type === id);
}

export function supportsMessagePresetModel(provider: AIProviderInfo, modelId: string): boolean {
  if (!modelId) return false;
  return provider.models?.availableModels?.some(model => model.modelId === modelId) === true ||
    provider.models?.currentModelId === modelId || provider.model_id === modelId;
}

export interface MessagePresetConfig {
  schemaVersion: number;
  agentId?: string;
  agentTitle?: string;
  agentWorkdir?: string;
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
  agentId: string;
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
  project?: MessagePreset[];
  errors: MessagePresetLoadError[];
  unavailable?: boolean;
}

interface MessagePresetCacheEntry {
  snapshot: MessagePresetSnapshot;
  refreshAfter: number;
  hydrated?: boolean;
  request?: AbortController;
}

const emptySnapshot: MessagePresetSnapshot = { errors: [] };
const cache = new Map<string, MessagePresetCacheEntry>();
const listeners = new Set<() => void>();
let cacheUserId: string | undefined;
let globalPresets: MessagePreset[] | undefined;
let requestSequence = 0;
let globalSequence = 0;

function notifyMessagePresets() {
  for (const listener of listeners) listener();
}

export function subscribeToMessagePresets(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getMessagePresetSnapshot(userId?: string, agentId?: string): MessagePresetSnapshot {
  return userId && userId === cacheUserId && agentId
    ? cache.get(agentId)?.snapshot ?? emptySnapshot
    : emptySnapshot;
}

export function getGlobalMessagePresetSnapshot(userId?: string) {
  return userId === cacheUserId ? globalPresets : undefined;
}

export function setMessagePresetCacheUser(userId?: string) {
  for (const entry of cache.values()) entry.request?.abort();
  cache.clear();
  cacheUserId = userId;
  globalPresets = undefined;
  globalSequence = 0;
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

function localCacheError(error: unknown): MessagePresetLoadError {
  return { scope: 'local', file: '', error: `IndexedDB: ${String(error)}` };
}

export async function refreshMessagePresets(userId: string, agentId: string): Promise<void> {
  if (userId !== cacheUserId) return;
  const now = Date.now();
  const entry = cache.get(agentId) ?? { snapshot: emptySnapshot, refreshAfter: 0 };
  if (entry.request || now < entry.refreshAfter) return;

  const request = new AbortController();
  const sequence = ++requestSequence;
  entry.request = request;
  cache.set(agentId, entry);
  const path = `/api/v1/config/message-presets/effective?agentId=${encodeURIComponent(agentId)}`;
  const cacheErrors: MessagePresetLoadError[] = [];

  try {
    if (!entry.hydrated) {
      try {
        const cached = await readCachedMessagePresets(userId, agentId);
        if (request.signal.aborted) return;
        entry.snapshot = { ...entry.snapshot, project: entry.snapshot.project ?? cached.project };
        globalPresets ??= cached.global;
        notifyMessagePresets();
      } catch (error) {
        cacheErrors.push(localCacheError(error));
      }
      if (request.signal.aborted) return;
      entry.hydrated = true;
    }
    const response = await fetch(path, { cache: 'no-store', signal: request.signal });
    const raw = await response.text().catch((error) => String(error));
    if (request.signal.aborted) return;
    const details = `GET ${response.url || path}\nHTTP ${response.status} ${response.statusText}\n\n${raw}`;
    const unavailable = [401, 403, 404].includes(response.status);

    let body: EffectiveMessagePresetsResponse | undefined;
    if (response.ok) {
      try {
        body = JSON.parse(raw) as EffectiveMessagePresetsResponse;
      } catch (error) {
        throw new Error(`${details}\n\n${String(error)}`);
      }
      if (body?.code !== 0 || body.agentId !== agentId ||
          !Array.isArray(body.project) || !Array.isArray(body.global)) {
        throw new Error(details);
      }
    }
    const errors = body ? body.errors ?? [] : [{ scope: 'effective', file: '', error: details }];
    const project = errors.some((error) => error.scope === 'project') ? undefined : body?.project;
    const global = errors.some((error) => error.scope === 'global') ? undefined : body?.global;
    const updateGlobal = global !== undefined && sequence >= globalSequence;
    if (updateGlobal) globalSequence = sequence;
    if (unavailable || project !== undefined || updateGlobal) {
      try {
        await writeCachedMessagePresets(userId, agentId, {
          project: unavailable ? null : project,
          global: updateGlobal ? global : undefined,
        }, request.signal);
      } catch (error) {
        cacheErrors.push(localCacheError(error));
      }
    }
    if (request.signal.aborted) return;
    if (updateGlobal && sequence === globalSequence) globalPresets = global;
    entry.snapshot = {
      project: unavailable ? undefined : project ?? entry.snapshot.project,
      errors: [...errors, ...cacheErrors],
      unavailable: unavailable || (!response.ok && entry.snapshot.unavailable),
    };
    entry.refreshAfter = response.ok && errors.length === 0 ? now + MESSAGE_PRESETS_REFRESH_MS : 0;
  } catch (error) {
    if (request.signal.aborted) return;
    entry.snapshot = {
      ...entry.snapshot,
      errors: [{ scope: 'effective', file: '', error: `GET ${path}\n\n${String(error)}` }, ...cacheErrors],
    };
    entry.refreshAfter = 0;
  } finally {
    if (!request.signal.aborted) {
      entry.request = undefined;
      notifyMessagePresets();
    }
  }
}

export async function dispatchMessagePresetsChanged(userId: string | undefined, agentId?: string, messages?: MessagePreset[]) {
  if (!userId || userId !== cacheUserId) return;
  for (const [id, entry] of cache) {
    if (agentId && id !== agentId) continue;
    entry.request?.abort();
    entry.request = undefined;
    entry.refreshAfter = 0;
  }
  try {
    if (messages !== undefined) {
      if (agentId) {
        const entry = cache.get(agentId) ?? { snapshot: emptySnapshot, refreshAfter: 0 };
        entry.snapshot = { project: messages, errors: [] };
        cache.set(agentId, entry);
      } else {
        globalPresets = messages;
        globalSequence = requestSequence;
      }
      notifyMessagePresets();
      await writeCachedMessagePresets(userId, agentId, agentId ? { project: messages } : { global: messages });
    }
  } finally {
    if (userId === cacheUserId) {
      window.dispatchEvent(new CustomEvent(MESSAGE_PRESETS_CHANGED_EVENT, { detail: { agentId } }));
    }
  }
}
