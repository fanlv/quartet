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

export async function loadPushMessages(cursor: string | undefined, signal: AbortSignal) {
  const query = cursor ? '?' + new URLSearchParams({ cursor }) : '';
  const response = await fetch(endpoint + query, { cache: 'no-store', signal });
  return readAPIResponse<PushMessagePage>(response);
}

export async function loadPushMessage(id: string, signal: AbortSignal) {
  const response = await fetch(endpoint + '/' + encodeURIComponent(id), { cache: 'no-store', signal });
  return readAPIResponse<PushMessage>(response);
}
