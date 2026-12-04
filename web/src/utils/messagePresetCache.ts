import type { MessagePreset } from './messagePresets';

let database: Promise<IDBDatabase> | undefined;

function openCache(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('quartet-message-presets', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('presets'); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  }).catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}

function readScope(store: IDBObjectStore, key: string[]): Promise<MessagePreset[] | undefined> {
  return new Promise((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : undefined);
    request.onerror = () => reject(request.error);
  });
}

export async function readCachedMessagePresets(userId: string, workspaceId: string) {
  const db = await openCache();
  const store = db.transaction('presets').objectStore('presets');
  const [project, global] = await Promise.all([
    readScope(store, [userId, workspaceId]),
    readScope(store, [userId]),
  ]);
  return { project, global };
}

export async function writeCachedMessagePresets(
  userId: string,
  workspaceId: string | undefined,
  updates: { project?: MessagePreset[] | null; global?: MessagePreset[] },
  signal?: AbortSignal,
) {
  const db = await openCache();
  if (signal?.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('presets', 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    const store = transaction.objectStore('presets');
    if (workspaceId && updates.project !== undefined) {
      const key = [userId, workspaceId];
      if (updates.project === null) store.delete(key);
      else store.put(updates.project, key);
    }
    if (updates.global !== undefined) {
      store.put(updates.global, [userId]);
    }
  });
}
