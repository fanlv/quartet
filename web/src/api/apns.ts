import { readAPIResponse } from './response';

export type APNSEnvironment = 'development' | 'production';

export interface APNSKeyMetadata {
  teamId: string;
  keyId: string;
  bundleId: string;
  environment: APNSEnvironment;
}

export interface APNSKeyStatus extends APNSKeyMetadata {
  enabled: boolean;
  external?: boolean;
}

export interface APNSSendResult {
  keyId?: string;
  at: string;
  test?: boolean;
  apnsStatus?: number;
  apnsId?: string;
  error?: string;
}

export interface APNSDeviceRegistration {
  id: string;
  deviceModel?: string;
  userId: string;
  username?: string;
  displayName?: string;
  bundleId: string;
  environment: APNSEnvironment;
  updatedAt: string;
}

export interface APNSSettingsStatus {
  available: boolean;
  keys: APNSKeyStatus[];
  devices: APNSDeviceRegistration[];
  configurationError?: string;
  lastResult?: APNSSendResult;
}

const base = '/api/v1/system/apns';

async function settingsRequest(path: string, options: RequestInit) {
  const response = await fetch(base + path, { cache: 'no-store', ...options });
  return (await readAPIResponse<{ status: APNSSettingsStatus }>(response)).status;
}

export function loadAPNSSettings(signal: AbortSignal) {
  return settingsRequest('', { signal });
}

export async function uploadAPNSKey(metadata: APNSKeyMetadata, file: File, signal: AbortSignal) {
  const privateKey = await file.text();
  return settingsRequest('/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...metadata, privateKey }),
    signal,
  });
}

export function changeAPNSKey(keyId: string, action: 'enable' | 'disable' | 'delete', signal: AbortSignal) {
  const path = '/keys/' + encodeURIComponent(keyId);
  return action === 'delete'
    ? settingsRequest(path, { method: 'DELETE', signal })
    : settingsRequest(path + '/' + action, { method: 'POST', signal });
}

export async function testAPNSKey(keyId: string, signal: AbortSignal) {
  const response = await fetch(base + '/keys/' + encodeURIComponent(keyId) + '/test', {
    method: 'POST',
    signal,
  });
  return (await readAPIResponse<{ result: APNSSendResult }>(response)).result;
}
