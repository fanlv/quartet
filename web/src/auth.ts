import { useEffect, useState } from 'react';
import { setMessagePresetCacheUser } from './utils/messagePresets';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  roleIds: string[];
  status: string;
  mustChangePassword: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AuthPrincipal {
  user: AuthUser;
  permissions: string[];
  csrfToken: string;
}

const AUTH_CHANGED_EVENT = 'quartet:auth-changed';
export const AUTH_EXPIRED_EVENT = 'quartet:auth-expired';

let currentPrincipal: AuthPrincipal | null = null;

export function setAuthPrincipal(principal: AuthPrincipal | null) {
  if (currentPrincipal?.user.id !== principal?.user.id ||
      currentPrincipal?.csrfToken !== principal?.csrfToken ||
      currentPrincipal?.permissions.includes('message-presets.read') !== principal?.permissions.includes('message-presets.read')) {
    setMessagePresetCacheUser(principal?.permissions.includes('message-presets.read') ? principal.user.id : undefined);
  }
  currentPrincipal = principal;
  window.dispatchEvent(new CustomEvent(AUTH_CHANGED_EVENT, { detail: principal }));
}

export function getCSRFToken(): string {
  return currentPrincipal?.csrfToken ?? '';
}

export function useAuthPrincipal(): AuthPrincipal | null {
  const [principal, setPrincipal] = useState<AuthPrincipal | null>(() => currentPrincipal);
  useEffect(() => {
    const update = (event: Event) => setPrincipal((event as CustomEvent<AuthPrincipal | null>).detail);
    window.addEventListener(AUTH_CHANGED_EVENT, update);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, update);
  }, []);
  return principal;
}

