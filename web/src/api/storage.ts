import { readAPIResponse } from './response';
import type {
  StorageCleanupResult, StorageHistoryCleanupResult, StorageHistoryFilter, StorageHistoryPreview, StorageOverview,
} from '../types/storage';

const base = '/api/v1/system/storage';

export async function loadStorage(signal: AbortSignal) {
  const response = await fetch(base, { cache: 'no-store', signal });
  return readAPIResponse<StorageOverview>(response);
}

export function refreshStorage(signal: AbortSignal) {
  return postStorage<StorageOverview>('/refresh', {}, signal);
}

export async function cleanStorage(ids: string[], signal: AbortSignal) {
  return postStorage<{ results: StorageCleanupResult[] }>('/cleanup', { ids }, signal);
}

export function previewStorageHistory(filter: StorageHistoryFilter, signal: AbortSignal) {
  return postStorage<StorageHistoryPreview>('/history-cleanup/preview', filter, signal);
}

export function cleanStorageHistory(filter: StorageHistoryFilter, snapshot: string, signal: AbortSignal) {
  return postStorage<StorageHistoryCleanupResult>('/history-cleanup', { ...filter, snapshot }, signal);
}

async function postStorage<T>(path: string, body: object, signal: AbortSignal) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  return readAPIResponse<T>(response);
}
