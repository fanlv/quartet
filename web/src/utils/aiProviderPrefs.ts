import type { AIProviderInfo, ModelInfoACP } from '../types';

// AIProviderPrefs mirrors repository.AIProviderPrefs (Go). Current entries are keyed by
// stable AIProviderID; command/type keys are read only as a migration fallback.
export interface AIProviderPrefs {
  favorite_model_ids?: string[];
  default_model_id?: string;
  default_mode?: string;
  default_thought_level?: string;
}

export type AIProviderPrefsMap = Record<string, AIProviderPrefs>;

// Module-level cache so the home composer, JobChat and the settings tab don't
// each re-fetch settings. Mirrors the lightweight caching style of
// utils/workspace.ts. Call invalidateAIProviderPrefs() after a save to force a
// reload on the next fetch.
let cache: AIProviderPrefsMap | null = null;
let inflight: Promise<AIProviderPrefsMap> | null = null;

export function invalidateAIProviderPrefs(): void {
  cache = null;
  inflight = null;
}

export function prefsForAIProvider(map: AIProviderPrefsMap, aiProvider?: AIProviderInfo | null): AIProviderPrefs | undefined {
  if (!aiProvider) return undefined;
  return map[aiProvider.ai_provider_id] || map[aiProvider.type];
}

export async function fetchAIProviderPrefs(force = false): Promise<AIProviderPrefsMap> {
  if (!force && cache) return cache;
  if (!force && inflight) return inflight;
  const p = (async () => {
    try {
      const res = await fetch('/api/v1/config/settings/get');
      const data = await res.json().catch(() => null);
      const prefs: AIProviderPrefsMap = data?.code === 0 && data.settings?.ai_provider_prefs ? data.settings.ai_provider_prefs : {};
      cache = prefs;
      return prefs;
    } catch (err) {
      console.error('Failed to fetch AI Provider prefs:', err);
      cache = {};
      return cache;
    } finally {
      inflight = null;
    }
  })();
  inflight = p;
  return p;
}

// splitFavoriteModels partitions an AI Provider's available models into a pinned
// "favorites" group (ordered by the saved favoriteIds order, honoring pin
// order) followed by the rest. When there are no favorites the list is
// returned unchanged so callers can render a single flat group as before.
export function splitFavoriteModels(
  available: ModelInfoACP[],
  favoriteIds?: string[],
): { favorites: ModelInfoACP[]; rest: ModelInfoACP[] } {
  if (!favoriteIds || favoriteIds.length === 0) {
    return { favorites: [], rest: available };
  }
  const favSet = new Set(favoriteIds);
  const favorites = favoriteIds
    .map((id) => available.find((m) => m.modelId === id))
    .filter((m): m is ModelInfoACP => Boolean(m));
  const rest = available.filter((m) => !favSet.has(m.modelId));
  return { favorites, rest };
}

export interface ResolvedAIProviderDefaults {
  modelId?: string;
  modeId?: string;
  thoughtLevelId?: string;
}

// resolveAIProviderDefaults is the single source of truth for "which model/mode/
// thought_level should an AI Provider start on". It validates every saved default
// against the AI Provider's live available list and falls back when stale.
//
//   model: workspaceDefaultModel (if valid) > pref.default_model_id (if valid)
//          > availableModels[0]
//   mode / thought_level: pref default (if valid) else undefined (leave the
//          backend-seeded current value untouched — no list[0] forcing)
export function resolveAIProviderDefaults(
  aiProvider: AIProviderInfo,
  pref?: AIProviderPrefs,
  opts?: { workspaceDefaultModel?: string },
): ResolvedAIProviderDefaults {
  const out: ResolvedAIProviderDefaults = {};

  const models = aiProvider.models?.availableModels;
  if (models && models.length > 0) {
    const has = (id?: string) => !!id && models.some((m) => m.modelId === id);
    if (has(opts?.workspaceDefaultModel)) {
      out.modelId = opts!.workspaceDefaultModel;
    } else if (has(pref?.default_model_id)) {
      out.modelId = pref!.default_model_id;
    } else {
      out.modelId = models[0].modelId;
    }
  }

  const modes = aiProvider.modes?.availableModes;
  if (modes && pref?.default_mode && modes.some((m) => m.id === pref.default_mode)) {
    out.modeId = pref.default_mode;
  }

  const levels = aiProvider.thoughtLevels?.availableThoughtLevels;
  if (levels && pref?.default_thought_level && levels.some((m) => m.id === pref.default_thought_level)) {
    out.thoughtLevelId = pref.default_thought_level;
  }

  return out;
}

// applyDefaultsToAIProvider returns a new AIProviderInfo with the resolved defaults
// written into the current* fields. Pure (does not mutate input).
export function applyDefaultsToAIProvider(aiProvider: AIProviderInfo, resolved: ResolvedAIProviderDefaults): AIProviderInfo {
  let next = aiProvider;
  if (resolved.modelId && next.models && next.models.currentModelId !== resolved.modelId) {
    next = { ...next, models: { ...next.models, currentModelId: resolved.modelId } };
  }
  if (resolved.modeId && next.modes && next.modes.currentModeId !== resolved.modeId) {
    next = { ...next, modes: { ...next.modes, currentModeId: resolved.modeId } };
  }
  if (resolved.thoughtLevelId && next.thoughtLevels && next.thoughtLevels.currentThoughtLevelId !== resolved.thoughtLevelId) {
    next = { ...next, thoughtLevels: { ...next.thoughtLevels, currentThoughtLevelId: resolved.thoughtLevelId } };
  }
  return next;
}
