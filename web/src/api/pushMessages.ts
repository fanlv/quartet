import { readAPIResponse } from './response';

export interface PushMessageSummary {
  id: string;
  title: string;
  createdAt: number;
}

export interface PushMessage extends PushMessageSummary {
  content: string;
}

export interface PushMessagePage {
  messages: PushMessageSummary[];
  nextCursor?: string;
}

const endpoint = '/api/v1/push/messages';

export async function loadPushMessages(query: string, cursor: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (cursor) params.set('cursor', cursor);
  const response = await fetch(endpoint + '?' + params, { cache: 'no-store', signal });
  return readAPIResponse<PushMessagePage>(response);
}

export async function loadPushMessage(id: string, signal: AbortSignal) {
  const response = await fetch(endpoint + '/' + encodeURIComponent(id), { cache: 'no-store', signal });
  return readAPIResponse<PushMessage>(response);
}
