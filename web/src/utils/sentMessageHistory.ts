import type { FileAttachment } from '../types';

export interface SentMessageHistoryItem {
  id: string;
  ts: number;
  content: string;
  imageUrls?: string[];
  fileAttachments?: FileAttachment[];
}

export function composerDraftFromHistory({ content, imageUrls = [], fileAttachments = [] }: SentMessageHistoryItem) {
  const attachmentOnly = (content === '[image]' || content === '[file]') &&
    (imageUrls.length > 0 || fileAttachments.length > 0);
  return { text: attachmentOnly ? '' : content, imageUrls, fileAttachments };
}

interface LocalSentMessagePayload {
  v: 1;
  items: SentMessageHistoryItem[];
}

const LOCAL_SENT_MESSAGE_LIMIT = 50;
const LOCAL_SENT_MESSAGE_KEY = 'quartet:sent_history';
const historyListeners = new Set<() => void>();
let cachedRawHistory: string | null | undefined;
let cachedHistory: SentMessageHistoryItem[] = [];

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function genLocalId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  }
}

function parseSentMessages(raw: string | null): SentMessageHistoryItem[] {
  if (!raw) return [];
  const parsed = safeJsonParse<LocalSentMessagePayload | SentMessageHistoryItem[]>(raw);
  if (!parsed) return [];
  const items = Array.isArray(parsed) ? parsed : parsed.v === 1 ? parsed.items : null;
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && typeof item.content === 'string')
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id : genLocalId(),
      ts: typeof item.ts === 'number' ? item.ts : Date.now(),
      content: item.content,
      imageUrls: Array.isArray(item.imageUrls) ? item.imageUrls.filter((url) => typeof url === 'string') : undefined,
      fileAttachments: Array.isArray(item.fileAttachments)
        ? item.fileAttachments.filter((file) => file && typeof file.path === 'string' && typeof file.name === 'string')
        : undefined,
    }))
    .slice(0, LOCAL_SENT_MESSAGE_LIMIT);
}

function readLegacySentMessages(): SentMessageHistoryItem[] {
  const itemsById = new Map<string, SentMessageHistoryItem>();
  const prefix = LOCAL_SENT_MESSAGE_KEY + ':';
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(prefix)) continue;
    // The workspace-to-Agent migration may have copied the same items to two keys.
    for (const item of parseSentMessages(localStorage.getItem(key))) itemsById.set(item.id, item);
  }
  return [...itemsById.values()].sort((a, b) => b.ts - a.ts).slice(0, LOCAL_SENT_MESSAGE_LIMIT);
}

export function readLocalSentMessages(): SentMessageHistoryItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_SENT_MESSAGE_KEY);
    if (raw !== cachedRawHistory) {
      cachedHistory = raw === null ? readLegacySentMessages() : parseSentMessages(raw);
      cachedRawHistory = raw;
    }
  } catch {
    // Keep history available in memory if local storage is unavailable.
  }
  return cachedHistory;
}

export function subscribeToLocalSentMessages(listener: () => void) {
  const handleStorage = (event: StorageEvent) => {
    if (event.key === LOCAL_SENT_MESSAGE_KEY || event.key === null) listener();
  };
  historyListeners.add(listener);
  window.addEventListener('storage', handleStorage);
  return () => {
    historyListeners.delete(listener);
    window.removeEventListener('storage', handleStorage);
  };
}

export function appendLocalSentMessage(item: Omit<SentMessageHistoryItem, 'id' | 'ts'>) {
  const nextItem = { ...item, id: genLocalId(), ts: Date.now() };
  cachedHistory = [nextItem, ...readLocalSentMessages()].slice(0, LOCAL_SENT_MESSAGE_LIMIT);
  try {
    const payload: LocalSentMessagePayload = { v: 1, items: cachedHistory };
    const raw = JSON.stringify(payload);
    localStorage.setItem(LOCAL_SENT_MESSAGE_KEY, raw);
    cachedRawHistory = raw;
  } catch {
    // Keep the new item in the in-memory history if the write fails.
  }
  historyListeners.forEach((listener) => listener());
}
