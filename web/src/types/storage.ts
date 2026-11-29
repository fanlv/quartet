export interface StorageItem {
  id: string;
  kind: 'quartet' | 'dependency';
  name?: string;
  path?: string;
  resolvedPath?: string;
  bytes: number | null;
  cleanupBytes?: number;
  missing?: boolean;
  error?: string;
}

export interface StorageOverview {
  root: string;
  items: StorageItem[];
}

export interface StorageCleanupResult {
  id: string;
  removedBytes: number;
  removedFiles: number;
  error?: string;
}
