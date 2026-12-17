import { getCSRFToken } from '../auth';
import { requestPreviewJSON } from './fileShare';
import { readAPIResponse } from './response';

export interface PushMessageSummary {
  id: string;
  title: string;
  createdAt: number;
  readAt?: number;
}

export interface PushMessage extends PushMessageSummary {
  content: string;
}

export interface PushMessagePage {
  messages: PushMessageSummary[];
  nextCursor?: string;
}

const endpoint = '/api/v1/push/messages';

export async function loadPushMessages(cursor: string | undefined, unreadOnly: boolean, signal: AbortSignal) {
  const query = new URLSearchParams();
  if (cursor) query.set('cursor', cursor);
  if (unreadOnly) query.set('unreadOnly', 'true');
  const response = await fetch(query.size ? `${endpoint}?${query}` : endpoint, { cache: 'no-store', signal });
  return readAPIResponse<PushMessagePage>(response);
}

export async function loadPushMessage(id: string, signal: AbortSignal) {
  const response = await fetch(endpoint + '/' + encodeURIComponent(id), { cache: 'no-store', signal });
  return readAPIResponse<PushMessage>(response);
}

export async function requestPushMessageShare(
  { id, createdAt }: PushMessageSummary,
  method: 'GET' | 'POST' | 'DELETE',
  signal: AbortSignal,
): Promise<string> {
  const url = `${endpoint}/${encodeURIComponent(id)}/share?createdAt=${createdAt}`;
  const data = await requestPreviewJSON<{ code: number; token?: string }>(url, { method, cache: 'no-store', signal });
  if (data.code !== 0 || (method === 'POST' && !data.token)) {
    throw new Error(`${method} ${url} returned an invalid response\n${JSON.stringify(data)}`);
  }
  return data.token ?? '';
}

export async function markPushMessageRead({ id, createdAt }: PushMessageSummary): Promise<number> {
  const url = new URL(`${endpoint}/${encodeURIComponent(id)}/read`, window.location.origin);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCSRFToken() },
      body: JSON.stringify({ createdAt, readAt: Date.now() }),
    });
  } catch (error) {
    throw new Error(`PUT ${url}\n\n${String(error)}`);
  }
  const original = response.clone();
  try {
    const receipt = await readAPIResponse<{ readAt: number }>(response);
    if (!Number.isSafeInteger(receipt.readAt) || receipt.readAt <= 0) throw new Error('Invalid push message read timestamp');
    return receipt.readAt;
  } catch (error) {
    const raw = await original.text().catch(cause => String(cause));
    throw new Error(`PUT ${url}\nHTTP ${response.status}\n\n${String(error)}\n\n${raw}`);
  }
}
