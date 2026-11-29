import { readAPIResponse } from './response';
import type { StorageCleanupResult, StorageOverview } from '../types/storage';

const base = '/api/v1/system/storage';

export async function loadStorage(signal: AbortSignal) {
  const response = await fetch(base, { cache: 'no-store', signal });
  return readAPIResponse<StorageOverview>(response);
}

export async function cleanStorage(ids: string[], signal: AbortSignal) {
  const response = await fetch(`${base}/cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
    signal,
  });
  return readAPIResponse<{ results: StorageCleanupResult[] }>(response);
}
