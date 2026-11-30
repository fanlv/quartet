import { useEffect, useState } from 'react';
import type { SystemStats } from '../types/systemStats';

const endpoint = '/api/v1/stats/system';

export function useSystemStats() {
  const [data, setData] = useState<SystemStats | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (document.hidden || pending || controller.signal.aborted) return;
      pending = true;
      setLoading(true);
      try {
        const response = await fetch(endpoint, { signal: controller.signal, cache: 'no-store' });
        const body = await response.text();
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}\n\n${body}`);
        }
        let sample: SystemStats;
        try {
          sample = JSON.parse(body) as SystemStats;
        } catch (cause) {
          throw new Error(`HTTP ${response.status} ${response.statusText}\n\n${body}\n\n${String(cause)}`);
        }
        if (!controller.signal.aborted) {
          setData(sample);
          setError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          setError(`GET ${new URL(endpoint, window.location.href).href}\n${detail}`);
        }
      } finally {
        pending = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    const onVisible = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 5_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [revision]);

  return {
    data,
    errors: [error, ...(data?.errors ?? [])].filter(Boolean),
    loading,
    refresh: () => setRevision((value) => value + 1),
  };
}
