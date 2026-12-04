import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from 'react';

type ConnectionStatus = 'connecting' | 'connected' | 'failed';

interface ConnectionStatusContextType {
  connected: boolean;
  status: ConnectionStatus;
  buildTime: string;
  lastError: string | null;
  /** Call when SSE stream disconnects unexpectedly */
  reportDisconnect: () => void;
  /** Call when SSE stream reconnects successfully */
  reportReconnect: () => void;
}

const ConnectionStatusContext = createContext<ConnectionStatusContextType>({
  connected: true,
  status: 'connected',
  buildTime: '',
  lastError: null,
  reportDisconnect: () => {},
  reportReconnect: () => {},
});

// The context hook lives alongside the provider so a single import covers
// both; disable the hot-reload warning here rather than splitting the module.
// eslint-disable-next-line react-refresh/only-export-components
export function useConnectionStatus() {
  return useContext(ConnectionStatusContext);
}

const HEALTH_URL = '/api/v1/health';
const HEALTH_CHECK_INTERVAL_MS = 30_000;
const RETRY_INTERVAL_MS = 5_000;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;

export function ConnectionStatusProvider({ children }: { children: ReactNode }) {
  // Keep the already loaded app usable while its first health probe is pending.
  const [phase, setPhase] = useState<ConnectionStatus | 'initial'>('initial');
  const connected = phase === 'connected' || phase === 'initial';
  const status = phase === 'initial' ? 'connecting' : phase;
  const [buildTime, setBuildTime] = useState('');
  const [lastError, setLastError] = useState<string | null>(null);
  const requestHealthCheck = useRef<(() => void) | null>(null);

  const reportDisconnect = useCallback(() => {
    setPhase(navigator.onLine ? 'connecting' : 'failed');
    requestHealthCheck.current?.();
  }, []);

  const reportReconnect = useCallback(() => {
    setPhase('connected');
    requestHealthCheck.current?.();
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeProbe: AbortController | null = null;

    function cancelHealthCheck() {
      clearTimeout(timer);
      activeProbe?.abort();
      activeProbe = null;
    }

    async function checkHealth() {
      cancelHealthCheck();
      if (document.visibilityState === 'hidden') return;
      if (navigator.onLine) {
        setPhase(current => current === 'failed' ? 'connecting' : current);
      }

      const probe = new AbortController();
      activeProbe = probe;
      const timeout = setTimeout(() => {
        probe.abort(new DOMException('Health check timed out', 'TimeoutError'));
      }, HEALTH_CHECK_TIMEOUT_MS);
      let delay = HEALTH_CHECK_INTERVAL_MS;
      let response: Response | undefined;
      try {
        response = await fetch(HEALTH_URL, { cache: 'no-store', signal: probe.signal });
        const body = await response.text();
        if (!response.ok) throw new Error(body);
        if (activeProbe !== probe) return;
        setPhase('connected');
        try {
          const health = JSON.parse(body) as { buildTime?: unknown } | null;
          if (typeof health?.buildTime === 'string' && health.buildTime) {
            setBuildTime(health.buildTime);
          }
        } catch {
          // Older backends can return a successful non-JSON health response.
        }
      } catch (error) {
        if (activeProbe !== probe) return;
        setPhase('failed');
        const request = `GET ${new URL(HEALTH_URL, window.location.origin).href}`;
        const status = response ? `\nHTTP ${response.status} ${response.statusText}`.trimEnd() : '';
        const detail = error instanceof Error ? error.message : String(error);
        setLastError(`${request}${status}\n\n${detail}`);
        delay = RETRY_INTERVAL_MS;
      } finally {
        clearTimeout(timeout);
        if (activeProbe === probe) {
          activeProbe = null;
          timer = setTimeout(checkHealth, delay);
        }
      }
    }

    const onOffline = () => {
      setPhase('failed');
      void checkHealth();
    };
    requestHealthCheck.current = () => { void checkHealth(); };
    window.addEventListener('online', checkHealth);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', checkHealth);
    void checkHealth();
    return () => {
      cancelHealthCheck();
      requestHealthCheck.current = null;
      window.removeEventListener('online', checkHealth);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', checkHealth);
    };
  }, []);

  return (
    <ConnectionStatusContext.Provider value={{ connected, status, buildTime, lastError, reportDisconnect, reportReconnect }}>
      {children}
    </ConnectionStatusContext.Provider>
  );
}
