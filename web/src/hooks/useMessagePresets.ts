import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useAuthPrincipal } from '../auth';
import {
  canReadMessagePresets,
  getMessagePresetSnapshot,
  MESSAGE_PRESETS_REFRESH_MS,
  refreshMessagePresets,
  subscribeToMessagePresets,
} from '../utils/messagePresets';

export function useMessagePresets(enabled: boolean, open: boolean) {
  const principal = useAuthPrincipal();
  const userId = enabled && canReadMessagePresets(principal?.permissions) ? principal?.user.id : undefined;
  const getSnapshot = useCallback(() => getMessagePresetSnapshot(userId), [userId]);
  const { messages, errors } = useSyncExternalStore(subscribeToMessagePresets, getSnapshot);

  useEffect(() => {
    if (!userId) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') void refreshMessagePresets(userId);
    };
    refresh();
    const timer = open ? window.setInterval(refresh, MESSAGE_PRESETS_REFRESH_MS) : undefined;
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [open, userId]);

  return {
    messages: messages ?? [],
    errors,
    loading: Boolean(userId && !messages && errors.length === 0),
  };
}
