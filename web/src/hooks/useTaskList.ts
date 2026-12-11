import { useCallback, useState } from 'react';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import { useJobList } from './useJobList';

const WORKSPACE_FILTER_KEY = 'home_filter_workspace_id';

export function useTaskList(enabled: boolean, { prefetch = false, refreshKey }: {
  prefetch?: boolean;
  refreshKey?: number;
} = {}) {
  const { connected } = useConnectionStatus();
  const [open, setOpen] = useState(false);
  const [filterWorkspaceId, setFilterWorkspaceId] = useState(() => {
    try { return localStorage.getItem(WORKSPACE_FILTER_KEY) || ''; } catch { return ''; }
  });
  const isOpen = enabled && open;
  const list = useJobList({
    workspaceId: filterWorkspaceId || undefined,
    excludeScheduled: true,
    disabled: !enabled || !connected || !(prefetch || isOpen),
    refreshKey,
  });

  const selectWorkspaceFilter = (workspaceId: string) => {
    setFilterWorkspaceId(workspaceId);
    try { localStorage.setItem(WORKSPACE_FILTER_KEY, workspaceId); } catch { /* ignore */ }
  };
  const close = useCallback(() => setOpen(false), []);

  return {
    ...list,
    connected,
    filterWorkspaceId,
    selectWorkspaceFilter,
    isOpen,
    open: () => setOpen(true),
    close,
  };
}
