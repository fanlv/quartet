export interface StorageItem {
  id: string;
  kind: 'quartet' | 'dependency';
  name?: string;
  path?: string;
  resolvedPath?: string;
  bytes: number | null;
  cleanupBytes?: number;
  missing?: boolean;
  pathOnly?: boolean;
  cachedAt?: string;
  error?: string;
}

export interface StorageOverview {
  root: string;
  items: StorageItem[];
  scannedAt?: string;
  refreshing?: boolean;
  error?: string;
  workspaces?: StorageCleanupWorkspace[];
}

export interface StorageCleanupWorkspace {
  id: string;
  title: string;
}

export interface StorageCleanupResult {
  id: string;
  removedBytes: number;
  removedFiles: number;
  error?: string;
}

export type StorageHistoryTarget = 'tasks' | 'uploads' | 'push-messages';

export interface StorageHistoryFilter {
  target: StorageHistoryTarget;
  workspaceId?: string;
  beforeDate: string;
}

export interface StorageHistoryPreview {
  count: number;
  bytes: number;
  skippedCount: number;
  snapshot: string;
}

export interface StorageHistoryCleanupResult {
  removedCount: number;
  removedBytes: number;
  skippedCount: number;
  error?: string;
}
