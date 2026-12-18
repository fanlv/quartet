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

export interface MessagePresetsResponse {
  code: number;
  revision: string;
  config: { messages: MessagePreset[] };
}

export const MESSAGE_PRESETS_URL = '/api/v1/config/message-presets/global';
export const MESSAGE_PRESETS_REFRESH_MS = 60_000;

export function canReadMessagePresets(permissions: string[] = []): boolean {
  return permissions.includes('config.read') || permissions.includes('message-presets.read');
}

export function canWriteMessagePresets(permissions: string[] = []): boolean {
  return permissions.includes('config.write') || permissions.includes('message-presets.write');
}

export async function readMessagePresetsResponse(response: Response, method: 'GET' | 'PUT'): Promise<MessagePresetsResponse> {
  const raw = await response.text();
  const details = `${method} ${response.url || MESSAGE_PRESETS_URL}\nHTTP ${response.status} ${response.statusText}\n\n${raw}`;
  if (!response.ok) throw new Error(details);
  let body: MessagePresetsResponse;
  try {
    body = JSON.parse(raw) as MessagePresetsResponse;
  } catch (error) {
    throw new Error(`${details}\n\n${String(error)}`);
  }
  if (body?.code !== 0 || typeof body.revision !== 'string' || !Array.isArray(body.config?.messages)) {
    throw new Error(details);
  }
  return body;
}

interface MessagePresetSnapshot {
  messages?: MessagePreset[];
  errors: string[];
}

const emptySnapshot: MessagePresetSnapshot = { errors: [] };
const listeners = new Set<() => void>();
let cacheUserId: string | undefined;
let snapshot = emptySnapshot;
let hydrated = false;
let refreshAfter = 0;
let refreshRequest: AbortController | undefined;

function notifyMessagePresets() {
  for (const listener of listeners) listener();
}

export function subscribeToMessagePresets(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getMessagePresetSnapshot(userId?: string): MessagePresetSnapshot {
  return userId && userId === cacheUserId ? snapshot : emptySnapshot;
}

export function setMessagePresetCacheUser(userId?: string) {
  refreshRequest?.abort();
  refreshRequest = undefined;
  cacheUserId = userId;
  snapshot = emptySnapshot;
  hydrated = false;
  refreshAfter = 0;
  notifyMessagePresets();
}

export async function refreshMessagePresets(userId: string): Promise<void> {
  if (userId !== cacheUserId || refreshRequest || Date.now() < refreshAfter) return;

  const request = new AbortController();
  const { signal } = request;
  refreshRequest = request;
  const cacheErrors: string[] = [];
  let unavailable = false;

  try {
    if (!hydrated) {
      try {
        const messages = await readCachedMessagePresets(userId);
        if (signal.aborted) return;
        snapshot = { ...snapshot, messages };
        notifyMessagePresets();
      } catch (error) {
        cacheErrors.push(`IndexedDB: ${String(error)}`);
      }
      if (signal.aborted) return;
      hydrated = true;
    }

    const response = await fetch(MESSAGE_PRESETS_URL, { cache: 'no-store', signal });
    if (signal.aborted) return;
    unavailable = [401, 403, 404].includes(response.status);
    const { config } = await readMessagePresetsResponse(response, 'GET');
    if (signal.aborted) return;
    try {
      await writeCachedMessagePresets(userId, config.messages, signal);
    } catch (error) {
      cacheErrors.push(`IndexedDB: ${String(error)}`);
    }
    if (signal.aborted) return;
    snapshot = { messages: config.messages, errors: cacheErrors };
    refreshAfter = Date.now() + MESSAGE_PRESETS_REFRESH_MS;
  } catch (error) {
    if (signal.aborted) return;
    if (unavailable) {
      try {
        await writeCachedMessagePresets(userId, null, signal);
      } catch (cacheError) {
        cacheErrors.push(`IndexedDB: ${String(cacheError)}`);
      }
    }
    if (signal.aborted) return;
    snapshot = {
      messages: unavailable ? undefined : snapshot.messages,
      errors: [error instanceof Error ? error.message : String(error), ...cacheErrors],
    };
  } finally {
    if (refreshRequest === request) {
      refreshRequest = undefined;
      notifyMessagePresets();
    }
  }
}

export async function cacheSavedMessagePresets(userId: string | undefined, messages: MessagePreset[]) {
  if (!userId || userId !== cacheUserId) return;
  refreshRequest?.abort();
  refreshRequest = undefined;
  hydrated = true;
  refreshAfter = Date.now() + MESSAGE_PRESETS_REFRESH_MS;
  const saved: MessagePresetSnapshot = { messages, errors: [] };
  snapshot = saved;
  notifyMessagePresets();
  try {
    await writeCachedMessagePresets(userId, messages);
  } catch (error) {
    if (snapshot !== saved) return;
    snapshot = { ...saved, errors: [`IndexedDB: ${String(error)}`] };
    notifyMessagePresets();
  }
}
