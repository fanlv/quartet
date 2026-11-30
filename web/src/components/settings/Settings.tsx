import { lazy, Suspense, useState, useEffect, useId, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthPrincipal } from '../../auth';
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
    key: 'agents',
    labelKey: 'settings.categories.agents',
    icon: '📦',
    tabs: [
      { key: 'agents', labelKey: 'settings.agentManagement.tabs.catalog', anyPermissions: ['agent.manage'] },
      { key: 'codex', labelKey: 'settings.codexAccounts.title', anyPermissions: ['agent.manage'] },
      { key: 'agent-env', labelKey: 'settings.agentManagement.tabs.env', anyPermissions: ['agent.manage'] },
      { key: 'agent-defaults', labelKey: 'settings.agentManagement.tabs.defaults', anyPermissions: ['agent.manage'] },
      { key: 'agent-roles', labelKey: 'settings.agentManagement.tabs.roles', anyPermissions: ['agent.manage'] },
      { key: 'eino', labelKey: 'settings.tabs.eino', anyPermissions: ['config.write'] },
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
   *  the directory agents actually run in. */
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
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [messagePresetsDirty, setMessagePresetsDirty] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const confirmLeavingTab = () =>
    activeTab !== 'message-presets' || !messagePresetsDirty || window.confirm(t('settings.messagePresets.discardConfirm'));

  const requestClose = () => {
    if (confirmLeavingTab()) onClose();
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

  // iPad/手机端：使用 visualViewport API 检测键盘弹出，动态调整模态框高度
  // 解决 position:fixed 元素不随键盘缩小导致输入框被遮挡的问题
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const handleResize = () => {
      const modal = modalRef.current;
      const overlay = modal?.parentElement;
      if (!modal || !overlay) return;
      const keyboardHeight = window.innerHeight - vv.height;
      const nextKeyboardOpen = keyboardHeight > 100;
      setKeyboardOpen(nextKeyboardOpen);

      if (nextKeyboardOpen) {
        // 键盘弹出 — 缩小模态框高度，overlay 顶部对齐
        const h = vv.height;
        modal.style.height = `${h - 20}px`;
        modal.style.maxHeight = `${h - 20}px`;
        overlay.style.alignItems = 'flex-start';
        overlay.style.paddingTop = `${vv.offsetTop + 10}px`;

        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLSelectElement) {
          window.setTimeout(() => {
            activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 120);
        }
      } else {
        // 键盘收起 — 恢复默认
        modal.style.height = '';
        modal.style.maxHeight = '';
        overlay.style.alignItems = '';
        overlay.style.paddingTop = '';
      }
    };

    vv.addEventListener('resize', handleResize);
    vv.addEventListener('scroll', handleResize);
    handleResize();
    return () => {
      vv.removeEventListener('resize', handleResize);
      vv.removeEventListener('scroll', handleResize);
      setKeyboardOpen(false);
    };
  }, []);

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
    <div className="settings-overlay" onClick={requestClose} data-testid="settings-overlay">
      <div
        className={`settings-modal ${keyboardOpen ? 'settings-modal-keyboard-open' : ''}`}
        ref={modalRef}
        onClick={(e) => e.stopPropagation()}
        data-testid="settings-modal"
      >
        <div className="settings-header">
          <h2 className="settings-title">{t('settings.title')}</h2>
          <button
            type="button"
            className="settings-close-btn"
            aria-label={t('common.close')}
            onClick={requestClose}
            data-testid="settings-close-button"
          >
            ×
          </button>
        </div>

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
                  onSettingsChanged={onSettingsChanged}
                  onMessagePresetsDirtyChange={setMessagePresetsDirty}
                  onOpenCodexAccounts={openCodexAccounts}
                />
              </Suspense>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
