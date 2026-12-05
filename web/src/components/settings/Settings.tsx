import { lazy, Suspense, useState, useEffect, useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { setAuthPrincipal, useAuthPrincipal } from '../../auth';
import { PanelDialog } from '../PanelDialog';
import { SettingsSubTabs } from './SettingsSubTabs';
import './Settings.css';

const SettingsPanel = lazy(() =>
  import('./SettingsPanel').then((module) => ({ default: module.SettingsPanel })),
);

interface SettingsCategory {
  key: string;
  labelKey: string;
  icon: string;
  tabs: readonly { key: string; labelKey: string; anyPermissions?: readonly string[] }[];
}

const categoryDefs = [
  {
    key: 'account',
    labelKey: 'settings.categories.account',
    icon: '👤',
    tabs: [
      { key: 'account', labelKey: 'settings.tabs.account' },
      { key: 'general', labelKey: 'settings.general.sectionTitle', anyPermissions: ['config.write'] },
      { key: 'users', labelKey: 'settings.tabs.users', anyPermissions: ['users.read'] },
      { key: 'roles', labelKey: 'settings.tabs.roles', anyPermissions: ['roles.read'] },
    ],
  },
  {
    key: 'notifications',
    labelKey: 'settings.categories.notifications',
    icon: '🔔',
    tabs: [
      { key: 'lark', labelKey: 'settings.tabs.lark', anyPermissions: ['config.write'] },
      { key: 'wechat', labelKey: 'settings.tabs.wechat', anyPermissions: ['im.manage'] },
      { key: 'apns', labelKey: 'settings.tabs.apns', anyPermissions: ['system.manage'] },
    ],
  },
  {
    key: 'aiProviders',
    labelKey: 'settings.categories.aiProviders',
    icon: '📦',
    tabs: [
      { key: 'aiProviders', labelKey: 'settings.aiProviderManagement.tabs.catalog', anyPermissions: ['ai-provider.manage'] },
      { key: 'codex', labelKey: 'settings.codexAccounts.title', anyPermissions: ['ai-provider.manage'] },
      { key: 'ai-provider-env', labelKey: 'settings.aiProviderManagement.tabs.env', anyPermissions: ['ai-provider.manage'] },
      { key: 'ai-provider-defaults', labelKey: 'settings.aiProviderManagement.tabs.defaults', anyPermissions: ['ai-provider.manage'] },
      { key: 'ai-provider-roles', labelKey: 'settings.aiProviderManagement.tabs.roles', anyPermissions: ['ai-provider.manage'] },
    ],
  },
  {
    key: 'workspace',
    labelKey: 'settings.categories.workspace',
    icon: '🗂️',
    tabs: [
      { key: 'workspace', labelKey: 'settings.tabs.workspace', anyPermissions: ['workspace.write'] },
      { key: 'message-presets', labelKey: 'settings.tabs.messagePresets', anyPermissions: ['config.read', 'workspace.read'] },
      { key: 'skill', labelKey: 'settings.tabs.skill', anyPermissions: ['skills.read'] },
      { key: 'prompt', labelKey: 'settings.tabs.prompt', anyPermissions: ['config.write'] },
    ],
  },
  {
    key: 'system',
    labelKey: 'settings.categories.system',
    icon: '⚙️',
    tabs: [
      { key: 'proxy', labelKey: 'settings.proxy.title', anyPermissions: ['system.manage'] },
      { key: 'storage', labelKey: 'settings.tabs.storage', anyPermissions: ['system.manage'] },
      { key: 'logs', labelKey: 'settings.tabs.logs', anyPermissions: ['logs.manage'] },
    ],
  },
] as const satisfies readonly SettingsCategory[];

export type SettingsTab = (typeof categoryDefs)[number]['tabs'][number]['key'];

interface SettingsProps {
  onClose: () => void;
  onSettingsChanged?: () => void;
  initialTab?: SettingsTab;
  /** Active workspace, used by the Skill tab to scope project-level skills to
   *  the directory aiProviders actually run in. */
  workspaceId?: string;
}

export function Settings({ onClose, onSettingsChanged, initialTab = 'general', workspaceId }: SettingsProps) {
  const { t } = useTranslation();
  const principal = useAuthPrincipal();
  const visibleCategories = useMemo(
    () => categoryDefs.map((category) => ({
      ...category,
      tabs: category.tabs.filter((tab) =>
        !('anyPermissions' in tab) || tab.anyPermissions.some((permission) => principal?.permissions.includes(permission)),
      ),
    })).filter((category) => category.tabs.length > 0),
    [principal],
  );
  const [requestedTab, setRequestedTab] = useState(initialTab);
  const requestedCategory = categoryDefs.find((category) => category.tabs.some((tab) => tab.key === requestedTab));
  const activeCategory = visibleCategories.find((category) => category.key === requestedCategory?.key) ?? visibleCategories[0];
  const activeTab = activeCategory.tabs.find((tab) => tab.key === requestedTab)?.key ?? activeCategory.tabs[0].key;
  const [messagePresetsDirty, setMessagePresetsDirty] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const contentRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const confirmLeavingTab = () =>
    activeTab !== 'message-presets' || !messagePresetsDirty || window.confirm(t('settings.messagePresets.discardConfirm'));

  const requestClose = () => {
    if (confirmLeavingTab()) onClose();
  };

  const logout = async () => {
    if (accountBusy || !confirmLeavingTab()) return;
    setAccountBusy(true);
    setLogoutError('');
    const endpoint = '/api/v1/auth/logout';
    try {
      const response = await fetch(endpoint, { method: 'POST' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}\n${await response.text()}`);
      }
      setAuthPrincipal(null);
      window.location.reload();
    } catch (error) {
      setLogoutError(`POST ${endpoint}\n${error instanceof Error ? error.message : String(error)}`);
      setAccountBusy(false);
    }
  };

  const selectTab = (tab: SettingsTab) => {
    if (tab !== activeTab && confirmLeavingTab()) setRequestedTab(tab);
  };

  const openCodexAccounts = () => {
    selectTab('codex');
    document.getElementById(`${panelId}-codex`)?.focus();
  };

  useEffect(() => {
    if (requestedTab !== activeTab) setRequestedTab(activeTab);
  }, [requestedTab, activeTab]);

  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [activeTab]);

  // 输入框获得焦点时滚动到可视区域
  useEffect(() => {
    const container = contentRef.current;
    if (!container) return;

    const handleFocus = (e: Event) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
        setTimeout(() => {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 400);
      }
    };

    container.addEventListener('focusin', handleFocus);
    return () => container.removeEventListener('focusin', handleFocus);
  }, []);

  return (
    <PanelDialog title={t('settings.title')} onClose={requestClose} testId="settings">
      <div className="settings-body">
        <nav className="settings-nav" aria-label={t('settings.title')}>
          {visibleCategories.map((category) => (
            <button
              type="button"
              key={category.key}
              className={`settings-nav-item ${activeCategory.key === category.key ? 'active' : ''}`}
              onClick={() => {
                if (activeCategory.key !== category.key) selectTab(category.tabs[0].key);
              }}
              aria-current={activeCategory.key === category.key ? 'page' : undefined}
              data-testid="settings-tab"
              data-settings-tab={category.key}
            >
              <span className="settings-nav-icon" aria-hidden="true">{category.icon}</span>
              <span className="settings-nav-label">{t(category.labelKey)}</span>
            </button>
          ))}
        </nav>

        <div className="settings-main">
          <SettingsSubTabs
            activeTab={activeTab}
            ariaLabel={t(activeCategory.labelKey)}
            onSelect={selectTab}
            panelId={panelId}
            tabs={activeCategory.tabs.map((tab) => ({ key: tab.key, label: t(tab.labelKey) }))}
          />
          <div
            className="settings-content"
            ref={contentRef}
            id={panelId}
            role="tabpanel"
            aria-labelledby={`${panelId}-${activeTab}`}
            tabIndex={0}
            data-testid="settings-content"
            data-active-tab={activeTab}
          >
            <Suspense fallback={<div className="settings-content-loading" role="status">{t('common.loading')}</div>}>
              <SettingsPanel
                activeTab={activeTab}
                workspaceId={workspaceId}
                accountBusy={accountBusy}
                onAccountBusyChange={setAccountBusy}
                onSettingsChanged={onSettingsChanged}
                onMessagePresetsDirtyChange={setMessagePresetsDirty}
                onOpenCodexAccounts={openCodexAccounts}
              />
            </Suspense>
          </div>
          {principal && (
            <footer className="settings-footer">
              {logoutError && <pre className="settings-logout-error" role="alert">{logoutError}</pre>}
              <button type="button" className="settings-btn settings-btn-danger" disabled={accountBusy} onClick={() => void logout()}>
                {t('auth.logout')}
              </button>
            </footer>
          )}
        </div>
      </div>
    </PanelDialog>
  );
}
