import { useEffect, useSyncExternalStore } from 'react';
import type { AIProviderInfo } from '../types';

export function aiProviderConfigurationLabels(
  aiProvider: AIProviderInfo | null | undefined,
  modelId?: string | null,
  thoughtLevelId?: string | null,
): { modelName?: string; thoughtLevelName?: string } {
  const modelValue = modelId?.trim() || undefined;
  const thoughtLevelValue = thoughtLevelId?.trim() || undefined;
  const model = aiProvider?.models?.availableModels?.find(option => option.modelId === modelValue);
  const thoughtLevel = aiProvider?.thoughtLevels?.availableThoughtLevels?.find(option => option.id === thoughtLevelValue);
  return {
    modelName: model?.name?.trim() || modelValue,
    thoughtLevelName: thoughtLevel?.name?.trim() || thoughtLevelValue,
  };
}

// Minimal display projection of an AI Provider record, mirrored from the backend
// model.AIProviderDisplayInfo. Resolved on demand for historical references (old
// session serve commands, graph node snapshot AI Provider types) so history keeps
// rendering after an AI Provider is renamed or deleted.
export interface AIProviderDisplayInfo {
  aiProviderId: string;
  displayName: string;
  iconUrl: string;
  deleted: boolean;
}

// null means "resolved, but no catalog record matched" — the reference is an
// unknown AI Provider. undefined (absent from the map) means "not resolved yet".
type CacheValue = AIProviderDisplayInfo | null;

const cache = new Map<string, CacheValue>();
const queued = new Set<string>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let version = 0;

function notify() {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getVersion(): number {
  return version;
}

async function flushQueue(): Promise<void> {
  const ids = [...queued].filter((id) => !inFlight.has(id));
  if (ids.length === 0) return;
  for (const id of ids) {
    queued.delete(id);
    inFlight.add(id);
  }
  try {
    const res = await fetch('/api/v1/ai-provider/display-info/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    const data = res.ok ? await res.json().catch(() => null) : null;
    const aiProviders = (data?.aiProviders ?? {}) as Record<string, AIProviderDisplayInfo>;
    for (const id of ids) {
      cache.set(id, aiProviders[id] ?? null);
    }
  } catch (err) {
    // Leave the ids unresolved so the next ensure retries; the UI keeps its
    // previous fallback instead of sticking on a false "unknown AI Provider".
    console.warn('[aiProviderDisplay] resolve failed:', err);
  } finally {
    for (const id of ids) inFlight.delete(id);
    notify();
  }
}

// ensureAIProviderDisplays schedules private-mode resolution for references that
// are neither cached nor in flight. Calls are cheap: batching collapses a
// render pass into one POST.
export function ensureAIProviderDisplays(refs: Array<string | null | undefined>, force = false): void {
  let added = false;
  for (const raw of refs) {
    const ref = raw?.trim();
    if (!ref || (!force && cache.has(ref)) || inFlight.has(ref) || queued.has(ref)) continue;
    if (force) cache.delete(ref);
    queued.add(ref);
    added = true;
  }
  if (!added || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQueue();
  }, 50);
}

// peekAIProviderDisplay returns the cached resolution for a reference:
// undefined = not resolved yet, null = resolved to no record (unknown AI Provider).
export function peekAIProviderDisplay(ref: string | null | undefined): CacheValue | undefined {
  if (!ref) return undefined;
  return cache.get(ref);
}

// primeAIProviderDisplays fills the cache from a public share response's `aiProviders`
// map. Share pages never call the private resolve endpoint; whatever the
// public payload omits is treated as an unknown AI Provider.
export function primeAIProviderDisplays(aiProviders: Record<string, AIProviderDisplayInfo> | null | undefined): void {
  if (!aiProviders) return;
  let changed = false;
  for (const [ref, info] of Object.entries(aiProviders)) {
    if (!info) continue;
    const prev = cache.get(ref);
    if (prev && prev.aiProviderId === info.aiProviderId && prev.displayName === info.displayName && prev.iconUrl === info.iconUrl && prev.deleted === info.deleted) continue;
    cache.set(ref, info);
    changed = true;
  }
  if (changed) notify();
}

// markAIProviderDisplayUnknown records that a public share response carried no
// record for this reference. Only meaningful in share mode, where absence
// from the payload is authoritative (the share client has no other source).
export function markAIProviderDisplayUnknown(ref: string | null | undefined, force = false): void {
  if (!ref || (!force && cache.has(ref))) return;
  cache.set(ref, null);
  notify();
}

export function invalidateAIProviderDisplays(refs?: Array<string | null | undefined>): void {
  if (!refs) {
    cache.clear();
    notify();
    return;
  }
  let changed = false;
  for (const ref of refs) {
    if (ref && cache.delete(ref)) changed = true;
  }
  if (changed) notify();
}

// useAIProviderDisplay resolves one historical reference. In share mode
// (resolve=false) it only reads the primed cache; privately it schedules a
// batched resolve on miss.
export function useAIProviderDisplay(ref: string | null | undefined, resolve: boolean): CacheValue | undefined {
  useSyncExternalStore(subscribe, getVersion);
  useEffect(() => {
    if (resolve && ref && !cache.has(ref)) ensureAIProviderDisplays([ref]);
  }, [ref, resolve]);
  return peekAIProviderDisplay(ref);
}

// useAIProviderDisplayVersion re-renders the caller whenever any resolution lands.
// Used by components (JobChat) that resolve references for many sessions
// through plain callbacks instead of one hook per reference.
export function useAIProviderDisplayVersion(): number {
  return useSyncExternalStore(subscribe, getVersion);
}
