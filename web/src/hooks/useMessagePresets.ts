import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAuthPrincipal } from '../auth';
import {
  getGlobalMessagePresetSnapshot,
  getMessagePresetSnapshot,
  MESSAGE_PRESETS_CHANGED_EVENT,
  MESSAGE_PRESETS_REFRESH_MS,
  refreshMessagePresets,
  subscribeToMessagePresets,
} from '../utils/messagePresets';

export function useMessagePresets(workspaceId: string | undefined, enabled: boolean, open: boolean) {
  const principal = useAuthPrincipal();
  const userId = principal?.permissions.includes('workspace.read') ? principal.user.id : undefined;
  const activeWorkspaceId = enabled && userId ? workspaceId : undefined;
  const getSnapshot = useCallback(() => getMessagePresetSnapshot(userId, activeWorkspaceId), [userId, activeWorkspaceId]);
  const getGlobal = useCallback(() => getGlobalMessagePresetSnapshot(userId), [userId]);
  const snapshot = useSyncExternalStore(subscribeToMessagePresets, getSnapshot);
  const global = useSyncExternalStore(subscribeToMessagePresets, getGlobal);

  useEffect(() => {
    if (!activeWorkspaceId || !userId) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshMessagePresets(userId, activeWorkspaceId);
    };
    const handleChanged = (event: Event) => {
      const changedWorkspaceId = (event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId;
      if (!changedWorkspaceId || changedWorkspaceId === activeWorkspaceId) refresh();
    };

    refresh();
    const timer = open ? window.setInterval(refresh, MESSAGE_PRESETS_REFRESH_MS) : undefined;
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener(MESSAGE_PRESETS_CHANGED_EVENT, handleChanged);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener(MESSAGE_PRESETS_CHANGED_EVENT, handleChanged);
    };
  }, [activeWorkspaceId, open, userId]);

  const availableGlobal = activeWorkspaceId && !snapshot.unavailable ? global : undefined;
  return {
    project: snapshot.project ?? [],
    global: availableGlobal ?? [],
    errors: snapshot.errors,
    loading: Boolean(activeWorkspaceId && !snapshot.unavailable && !snapshot.project && !availableGlobal && snapshot.errors.length === 0),
  };
}
