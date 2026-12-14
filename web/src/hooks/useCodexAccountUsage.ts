import { useEffect, useState } from 'react';
import { fetchCodexAccountUsage, fetchSavedCodexAccountUsage, type CodexAccountUsageResponse } from '../api/codexAccounts';

interface UsageRead {
  key: string;
  snapshot?: CodexAccountUsageResponse;
  error?: string;
}

export function useCodexAccountUsage(accountId: string | undefined, revision: string | undefined, refresh = 0) {
  const [read, setRead] = useState<UsageRead | null>(null);
  const key = revision ? [accountId ?? 'current', revision, refresh].join('/') : undefined;
  const current = read?.key === key ? read : null;

  useEffect(() => {
    if (!key || !revision) return;
    const controller = new AbortController();
    const request = accountId === undefined
      ? fetchCodexAccountUsage(revision, controller.signal)
      : fetchSavedCodexAccountUsage(accountId, revision, controller.signal);
    void request.then(snapshot => {
      if (!controller.signal.aborted) setRead({ key, snapshot });
    }, error => {
      if (!controller.signal.aborted) setRead({ key, error: String(error) });
    });
    return () => controller.abort();
  }, [accountId, key, revision]);

  return { snapshot: current?.snapshot, error: current?.error, loading: Boolean(key && !current) };
}
