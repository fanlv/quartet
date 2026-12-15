import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../auth';
import { useConnectionStatus } from '../contexts/ConnectionStatus';
import type { JobListCache } from '../hooks/useJobList';
import type { AgentView } from '../utils/appRoute';
import type { TerminalTarget } from '../types/terminal';
import { AgentInstructionsEditor } from './AgentInstructionsEditor';
import { BackButton } from './BackButton';
import { ConnectionIndicator } from './ConnectionIndicator';
import { ConfirmDialog } from './ConfirmDialog';
import { FileBrowser } from './FileBrowser';
import { TerminalDialog } from './TerminalDialog';
import { TerminalIcon } from './TerminalIcon';
import './JobChat.css';
import './HomeNavigation.css';

const WEB_RESTART_POLL_INTERVAL_MS = 500;
const WEB_RESTART_PROBE_TIMEOUT_MS = 3000;
const WEB_RESTART_TIMEOUT_MS = 180_000;

interface WebHealthProbe {
  ok: boolean;
  instanceId: string;
}

export interface HomeNavigationProps {
  agentTitle?: string;
  agentPicker?: {
    onOpen: () => void;
    panelId?: string;
    disabled: boolean;
  };
  workdir?: string;
  homeFileBrowserRoot?: string | null;
  instructionsWorkdir?: string;
  terminalTarget?: TerminalTarget;
  refreshKey?: number;
  jobListCache?: JobListCache;
  activeView?: AgentView;
  onBack?: () => void;
  backLabel?: string;
  onOpenSettings?: () => void;
  onOpenStats?: () => void;
  taskListButton?: ReactNode;
  onOpenGraph?: () => void;
  onOpenTimers?: () => void;
  onOpenPushMessages?: () => void;
}

async function probeWebHealth(): Promise<WebHealthProbe> {
  try {
    const probeUrl = `/api/v1/health?restartProbe=${Date.now()}`;
    const res = await fetch(probeUrl, {
      cache: 'no-store',
      signal: AbortSignal.timeout(WEB_RESTART_PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, instanceId: '' };

    const body = await res.json().catch(() => null);
    return {
      ok: true,
      instanceId: typeof body?.instanceId === 'string' ? body.instanceId : '',
    };
  } catch {
    return { ok: false, instanceId: '' };
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitForWebRestart(previousHealth: WebHealthProbe): Promise<boolean> {
  const deadline = Date.now() + WEB_RESTART_TIMEOUT_MS;
  let sawUnavailable = false;

  while (Date.now() < deadline) {
    await wait(WEB_RESTART_POLL_INTERVAL_MS);
    const currentHealth = await probeWebHealth();
    if (!currentHealth.ok) {
      sawUnavailable = true;
      continue;
    }

    const instanceChanged = !!previousHealth.instanceId
      && !!currentHealth.instanceId
      && currentHealth.instanceId !== previousHealth.instanceId;
    const instanceAdded = previousHealth.ok
      && !previousHealth.instanceId
      && !!currentHealth.instanceId;
    if (instanceChanged || instanceAdded || sawUnavailable) return true;
  }

  return false;
}

async function fetchUserSettings(): Promise<{ avatarUrl: string }> {
  try {
    const res = await fetch('/api/v1/config/settings/get');
    const data = await res.json().catch(() => null);
    if (data?.code === 0 && data.settings) {
      return { avatarUrl: data.settings.avatar_url || '' };
    }
  } catch (err) {
    console.error('Failed to fetch user settings:', err);
  }
  return { avatarUrl: '' };
}

export function HomeNavigation({
  agentTitle,
  agentPicker,
  workdir = '',
  homeFileBrowserRoot,
  instructionsWorkdir = workdir,
  terminalTarget,
  refreshKey,
  jobListCache,
  activeView,
  onBack,
  backLabel,
  onOpenSettings,
  onOpenStats,
  taskListButton,
  onOpenGraph,
  onOpenTimers,
  onOpenPushMessages,
}: HomeNavigationProps) {
  const principal = useAuthPrincipal();
  const canReadConfig = principal?.permissions.includes('config.read') ?? false;
  const canReadFiles = principal?.permissions.includes('file.read') ?? false;
  const canWriteFiles = principal?.permissions.includes('file.write') ?? false;
  const canManageSystem = principal?.permissions.includes('system.manage') ?? false;
  const canOpenTerminal = principal?.permissions.includes('terminal.open') ?? false;
  const { buildTime } = useConnectionStatus();
  const { t, i18n } = useTranslation();
  const [userAvatarUrl, setUserAvatarUrl] = useState('');
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false);
  const [instructionsTarget, setInstructionsTarget] = useState('');
  const [webRestarting, setWebRestarting] = useState(false);
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);
  const [openedTerminal, setOpenedTerminal] = useState<TerminalTarget | null>(null);
  const terminalAgentId = terminalTarget?.agentId;
  const terminalJobId = terminalTarget?.jobId;
  const isHome = !activeView;
  const fileBrowserStorageKey = homeFileBrowserRoot !== undefined && principal
    ? `quartet:lastHomeFileDirectory:${principal.user.id}`
    : undefined;

  useEffect(() => setOpenedTerminal(null), [terminalAgentId, terminalJobId]);

  useEffect(() => {
    if (!isHome || !canReadConfig) {
      setUserAvatarUrl('');
      return;
    }
    let cancelled = false;
    void fetchUserSettings().then(({ avatarUrl }) => {
      if (!cancelled) setUserAvatarUrl(avatarUrl);
    });
    return () => { cancelled = true; };
  }, [canReadConfig, isHome, refreshKey]);

  const localizedBuildTime = useMemo(() => {
    if (!buildTime) return { full: '', compact: '' };
    const parsed = new Date(buildTime);
    if (Number.isNaN(parsed.getTime())) return { full: buildTime, compact: buildTime };
    const locale = i18n.resolvedLanguage || i18n.language;
    return {
      full: new Intl.DateTimeFormat(locale, {
        dateStyle: 'short',
        timeStyle: 'medium',
      }).format(parsed),
      compact: new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(parsed),
    };
  }, [buildTime, i18n.language, i18n.resolvedLanguage]);

  const navigationMark = userAvatarUrl ? (
    <img src={userAvatarUrl} alt="" className="header-user-avatar" referrerPolicy="no-referrer" />
  ) : (
    <svg className="header-logo-mark" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="8" width="16" height="12" rx="3" />
      <path d="M12 4v4" />
      <circle cx="12" cy="3" r="1" />
      <path d="M9.5 13h.01M14.5 13h.01" />
    </svg>
  );

  const viewItems = [
    {
      view: 'stats',
      title: t('stats.title'),
      label: t('stats.topbarTooltip'),
      onOpen: onOpenStats,
      icon: <path d="M18 20V10M12 20V4M6 20v-6" />,
    },
    {
      view: 'timers',
      title: t('timers.title'),
      label: t('timers.title'),
      onOpen: onOpenTimers,
      icon: (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </>
      ),
    },
    {
      view: 'pushMessages',
      title: t('pushMessages.title'),
      label: t('pushMessages.title'),
      onOpen: onOpenPushMessages,
      icon: <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />,
    },
    {
      view: 'graph',
      title: t('graph.header.title'),
      label: t('chat.headerActions.graph'),
      onOpen: onOpenGraph,
      icon: (
        <>
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="5" r="2" />
          <circle cx="19" cy="12" r="2" />
          <circle cx="12" cy="19" r="2" />
          <path d="M6.5 10.5 10.5 6.5M13.5 6.5 17.5 10.5M17.5 13.5 13.5 17.5M10.5 17.5 6.5 13.5" />
        </>
      ),
    },
  ];
  const visibleViewItems = viewItems.filter(({ onOpen }) => onOpen);
  const pageTitle = viewItems.find(({ view }) => view === activeView)?.title;
  const returnLabel = backLabel ?? t('chat.headerActions.home');

  const handleRestartWeb = async () => {
    if (webRestarting) return;
    setRestartConfirmOpen(false);
    setWebRestarting(true);
    try {
      const previousHealth = await probeWebHealth();
      const res = await fetch('/api/v1/system/restart-web', { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.code !== 0) {
        throw new Error(data?.msg || `HTTP ${res.status}`);
      }
      const restarted = await waitForWebRestart(previousHealth);
      if (!restarted) {
        throw new Error(t('system.restartWebTimeout', {
          logPath: data?.log_path || '/tmp/quartet-web-restart.log',
        }));
      }
      window.location.reload();
    } catch (err) {
      console.error('Failed to restart web services:', err);
      setWebRestarting(false);
      window.alert(t('system.restartWebFailed', { message: err instanceof Error ? err.message : String(err) }));
    }
  };

  return (
    <>
      <header className="chatbot-header home-navigation" data-testid={activeView ? 'home-navigation' : 'home-header'}>
        <div className="header-left">
          {activeView && onBack && <BackButton label={returnLabel} onClick={onBack} />}
          {activeView ? (
            <>
              <ConnectionIndicator />
              <h1 className="home-navigation-title">{pageTitle}</h1>
            </>
          ) : (
            <div className="header-logo">
              {navigationMark}
              <h1 className="header-logo-text" title={agentTitle}>
                {agentPicker ? (
                  <button
                    type="button"
                    className="home-navigation-agent-button"
                    onClick={agentPicker.onOpen}
                    disabled={agentPicker.disabled}
                    aria-expanded={!!agentPicker.panelId}
                    aria-controls={agentPicker.panelId}
                    title={t('groupChat.selectAgent')}
                  >
                    <span>{agentTitle || 'Quartet'}</span>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="m6 9 6 6 6-6" />
                    </svg>
                  </button>
                ) : agentTitle || 'Quartet'}
              </h1>
              <ConnectionIndicator cache={jobListCache} />
              {localizedBuildTime.full && (
                <span className="home-build-time" title={`${t('home.buildTime')}: ${buildTime}`} data-testid="home-build-time">
                  <span className="home-build-time-full">{t('home.buildTimeValue', { time: localizedBuildTime.full })}</span>
                  <span className="home-build-time-compact">{localizedBuildTime.compact}</span>
                </span>
              )}
            </div>
          )}
        </div>
        <nav className="header-nav" aria-label={t('chat.headerActions.navigation')}>
          {taskListButton}
          {canManageSystem && (
            <button
              className={`header-settings-btn header-restart-btn ${webRestarting ? 'restarting' : ''}`}
              onClick={() => setRestartConfirmOpen(true)}
              disabled={webRestarting}
              title={webRestarting ? t('system.restartWebRunning') : t('system.restartWeb')}
              aria-label={webRestarting ? t('system.restartWebRunning') : t('system.restartWeb')}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <polyline points="21 3 21 9 15 9" />
              </svg>
            </button>
          )}
          {visibleViewItems.map(({ view, label, onOpen, icon }) => (
            <button
              key={view}
              type="button"
              className="header-filebrowser-btn"
              onClick={activeView === view ? undefined : onOpen}
              title={label}
              aria-label={label}
              aria-current={activeView === view ? 'page' : undefined}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {icon}
              </svg>
            </button>
          ))}
          {canOpenTerminal && terminalTarget && (
            <button
              type="button"
              className="header-filebrowser-btn"
              title={t('terminal.open')}
              aria-label={t('terminal.open')}
              onClick={() => setOpenedTerminal(terminalTarget)}
            >
              <TerminalIcon />
            </button>
          )}
          {canWriteFiles && (
            <button
              type="button"
              className={`header-filebrowser-btn ${instructionsTarget ? 'active' : ''}`}
              onClick={() => setInstructionsTarget(instructionsWorkdir)}
              disabled={!instructionsWorkdir}
              title={t(instructionsWorkdir ? 'chat.headerActions.instructions' : 'settings.agent.noWorkdir')}
              aria-label={t('chat.headerActions.instructions')}
              aria-expanded={!!instructionsTarget}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
                <polyline points="10 9 9 9 8 9" />
              </svg>
            </button>
          )}
          {canReadFiles && (
            <button
              type="button"
              className={`header-filebrowser-btn ${fileBrowserOpen ? 'active' : ''}`}
              onClick={() => setFileBrowserOpen((open) => !open)}
              disabled={homeFileBrowserRoot === null}
              title={t('fileBrowser.browseDirectory')}
              aria-label={t('fileBrowser.browseDirectory')}
              aria-expanded={fileBrowserOpen}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" />
              </svg>
            </button>
          )}
        </nav>
        {onOpenSettings && (
          <button
            type="button"
            className="header-settings-btn home-navigation-settings"
            onClick={onOpenSettings}
            title={t('chat.headerActions.settings')}
            aria-label={t('chat.headerActions.settings')}
            data-testid="settings-open-button"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09A1.65 1.65 0 0 0 19.4 15z" />
            </svg>
          </button>
        )}
      </header>

      {canOpenTerminal && openedTerminal &&
        openedTerminal.agentId === terminalAgentId && openedTerminal.jobId === terminalJobId && (
          <TerminalDialog target={openedTerminal} workdir={openedTerminal.workdir} onClose={() => setOpenedTerminal(null)} />
        )}
      {canReadFiles && fileBrowserOpen && homeFileBrowserRoot !== null && createPortal(
        <FileBrowser
          rootPath={homeFileBrowserRoot ?? workdir}
          directoryStorageKey={fileBrowserStorageKey}
          onClose={() => setFileBrowserOpen(false)}
        />,
        document.body,
      )}

      {canWriteFiles && instructionsTarget && createPortal(
        <AgentInstructionsEditor
          workdir={instructionsTarget}
          file={isHome ? 'AGENTS.md' : undefined}
          onClose={() => setInstructionsTarget('')}
        />,
        document.body,
      )}

      {canManageSystem && restartConfirmOpen && (
        <ConfirmDialog
          title={t('system.restartWebConfirmTitle')}
          message={t('system.restartWebConfirmMessage')}
          cancelLabel={t('system.restartWebCancel')}
          confirmLabel={t('system.restartWebConfirm')}
          onClose={() => setRestartConfirmOpen(false)}
          onConfirm={handleRestartWeb}
        />
      )}
    </>
  );
}
