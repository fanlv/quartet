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

export async function readCachedMessagePresets(userId: string): Promise<MessagePreset[] | undefined> {
  const db = await openCache();
  const store = db.transaction('presets').objectStore('presets');
  return new Promise((resolve, reject) => {
    const request = store.get([userId]);
    request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : undefined);
    request.onerror = () => reject(request.error);
  });
}

export async function writeCachedMessagePresets(
  userId: string,
  messages: MessagePreset[] | null,
  signal?: AbortSignal,
) {
  const db = await openCache();
  if (signal?.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('presets', 'readwrite');
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    const store = transaction.objectStore('presets');
    if (messages === null) store.delete([userId]);
    else store.put(messages, [userId]);
  });
}
