import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAuthPrincipal } from '../auth';
import {
  getMessagePresetSnapshot,
  MESSAGE_PRESETS_CHANGED_EVENT,
  MESSAGE_PRESETS_REFRESH_MS,
  refreshMessagePresets,
  subscribeToMessagePresets,
} from '../utils/messagePresets';

export function useMessagePresets(workspaceId?: string, enabled = true) {
  const principal = useAuthPrincipal();
  const activeWorkspaceId = enabled && principal ? workspaceId : undefined;
  const getSnapshot = useCallback(() => getMessagePresetSnapshot(activeWorkspaceId), [activeWorkspaceId]);
  const snapshot = useSyncExternalStore(subscribeToMessagePresets, getSnapshot);

  useEffect(() => {
    if (!activeWorkspaceId) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshMessagePresets(activeWorkspaceId);
    };
    const handleChanged = (event: Event) => {
      const changedWorkspaceId = (event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId;
      if (!changedWorkspaceId || changedWorkspaceId === activeWorkspaceId) refresh();
    };

    refresh();
    const timer = window.setInterval(refresh, MESSAGE_PRESETS_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener(MESSAGE_PRESETS_CHANGED_EVENT, handleChanged);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener(MESSAGE_PRESETS_CHANGED_EVENT, handleChanged);
    };
  }, [activeWorkspaceId, principal]);

  return snapshot;
}
