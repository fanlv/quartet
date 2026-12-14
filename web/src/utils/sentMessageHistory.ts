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

export function readLocalSentMessages(storageKey: string): SentMessageHistoryItem[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = safeJsonParse<LocalSentMessagePayload | SentMessageHistoryItem[]>(raw);
    if (!parsed) return [];
    const items = Array.isArray(parsed)
      ? parsed
      : (parsed as LocalSentMessagePayload).v === 1 && Array.isArray((parsed as LocalSentMessagePayload).items)
      ? (parsed as LocalSentMessagePayload).items
      : [];
    return items
      .filter((it) => it && typeof it.content === 'string')
      .map((it) => ({
        id: typeof it.id === 'string' ? it.id : genLocalId(),
        ts: typeof it.ts === 'number' ? it.ts : Date.now(),
        content: String(it.content ?? ''),
        imageUrls: Array.isArray((it as SentMessageHistoryItem).imageUrls)
          ? (it as SentMessageHistoryItem).imageUrls!.filter((u) => typeof u === 'string')
          : undefined,
        fileAttachments: Array.isArray((it as SentMessageHistoryItem).fileAttachments)
          ? (it as SentMessageHistoryItem).fileAttachments!.filter((file) => file && typeof file.path === 'string' && typeof file.name === 'string')
          : undefined,
      }))
      .slice(0, LOCAL_SENT_MESSAGE_LIMIT);
  } catch {
    return [];
  }
}

function writeLocalSentMessages(storageKey: string, items: SentMessageHistoryItem[]) {
  try {
    const payload: LocalSentMessagePayload = { v: 1, items: items.slice(0, LOCAL_SENT_MESSAGE_LIMIT) };
    localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // ignore quota / private mode failures
  }
}

export function appendLocalSentMessage(storageKey: string, item: Omit<SentMessageHistoryItem, 'id' | 'ts'> & { id?: string; ts?: number }): SentMessageHistoryItem[] {
  const nextItem: SentMessageHistoryItem = {
    id: item.id || genLocalId(),
    ts: item.ts || Date.now(),
    content: item.content,
    imageUrls: item.imageUrls,
    fileAttachments: item.fileAttachments,
  };
  const prev = readLocalSentMessages(storageKey);
  const next = [nextItem, ...prev].slice(0, LOCAL_SENT_MESSAGE_LIMIT);
  writeLocalSentMessages(storageKey, next);
  return next;
}
