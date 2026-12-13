import { useCallback, useState } from 'react';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { useJobList } from './useJobList';

const AGENT_FILTER_KEY = 'home_filter_agent_id';

export function useTaskList(enabled: boolean, { prefetch = false, refreshKey }: {
  prefetch?: boolean;
  refreshKey?: number;
} = {}) {
  const { connected } = useConnectionStatus();
  const [open, setOpen] = useState(false);
  const [filterAgentId, setFilterAgentId] = useState(() => {
    try { return localStorage.getItem(AGENT_FILTER_KEY) || ''; } catch { return ''; }
  });
  const isOpen = enabled && open;
  const list = useJobList({
    agentId: filterAgentId || undefined,
    excludeScheduled: true,
    disabled: !enabled || !connected || !(prefetch || isOpen),
    refreshKey,
  });

  const selectAgentFilter = (agentId: string) => {
    setFilterAgentId(agentId);
    try { localStorage.setItem(AGENT_FILTER_KEY, agentId); } catch { /* ignore */ }
  };
  const close = useCallback(() => setOpen(false), []);

  return {
    ...list,
    connected,
    filterAgentId,
    selectAgentFilter,
    isOpen,
    open: () => setOpen(true),
    close,
  };
}
