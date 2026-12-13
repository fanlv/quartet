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

export function useMessagePresets(agentId: string | undefined, enabled: boolean, open: boolean) {
  const principal = useAuthPrincipal();
  const userId = principal?.permissions.includes('message-presets.read') ? principal.user.id : undefined;
  const activeAgentId = enabled && userId ? agentId : undefined;
  const getSnapshot = useCallback(() => getMessagePresetSnapshot(userId, activeAgentId), [userId, activeAgentId]);
  const getGlobal = useCallback(() => getGlobalMessagePresetSnapshot(userId), [userId]);
  const snapshot = useSyncExternalStore(subscribeToMessagePresets, getSnapshot);
  const global = useSyncExternalStore(subscribeToMessagePresets, getGlobal);

  useEffect(() => {
    if (!activeAgentId || !userId) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshMessagePresets(userId, activeAgentId);
    };
    const handleChanged = (event: Event) => {
      const changedAgentId = (event as CustomEvent<{ agentId?: string }>).detail?.agentId;
      if (!changedAgentId || changedAgentId === activeAgentId) refresh();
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
  }, [activeAgentId, open, userId]);

  const availableGlobal = activeAgentId && !snapshot.unavailable ? global : undefined;
  return {
    project: snapshot.project ?? [],
    global: availableGlobal ?? [],
    errors: snapshot.errors,
    loading: Boolean(activeAgentId && !snapshot.unavailable && !snapshot.project && !availableGlobal && snapshot.errors.length === 0),
  };
}
