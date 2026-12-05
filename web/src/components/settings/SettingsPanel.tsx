import type { ReactElement } from 'react';
import { GeneralSettings } from './GeneralSettings';
import { AccountSettings } from './AccountSettings';
import { UserManagement } from './UserManagement';
import { RoleManagement } from './RoleManagement';
import { PromptSettings } from './PromptSettings';
import { SkillSettings } from './SkillSettings';
import { AIProviderInstallSettings } from './AIProviderInstallSettings';
import { CodexAccountsSettings } from './CodexAccountsSettings';
import { ACPSettings } from './ACPSettings';
import { AIProviderDefaultsSettings } from './AIProviderDefaultsSettings';
import { AIProviderRoleSettings } from './AIProviderRoleSettings';
import { LarkSettings } from './LarkSettings';
import { WeChatSettings } from './WeChatSettings';
import { WorkspacesSettings } from './WorkspacesSettings';
import { LogsSettings } from './LogsSettings';
import { DataManagementSettings } from './DataManagementSettings';
import { APNSSettings } from './APNSSettings';
import { AIProviderProxySettings } from './AIProviderProxySettings';
import { MessagePresetSettings } from './MessagePresetSettings';
import type { SettingsTab } from './Settings';
import './WeChatSettings.css';
import './AuthManagement.css';

interface SettingsPanelProps {
  activeTab: SettingsTab;
  workspaceId?: string;
  accountBusy: boolean;
  onAccountBusyChange: (busy: boolean) => void;
  onSettingsChanged?: () => void;
  onMessagePresetsDirtyChange: (dirty: boolean) => void;
  onOpenCodexAccounts: () => void;
}

export function SettingsPanel({
  activeTab, workspaceId, accountBusy, onAccountBusyChange, onSettingsChanged, onMessagePresetsDirtyChange, onOpenCodexAccounts,
}: SettingsPanelProps): ReactElement {
  switch (activeTab) {
    case 'general':
      return <GeneralSettings onSettingsChanged={onSettingsChanged} />;
    case 'workspace':
      return <WorkspacesSettings />;
    case 'message-presets':
      return <MessagePresetSettings onDirtyChange={onMessagePresetsDirtyChange} />;
    case 'account':
      return <AccountSettings busy={accountBusy} onBusyChange={onAccountBusyChange} />;
    case 'users':
      return <UserManagement />;
    case 'roles':
      return <RoleManagement />;
    case 'prompt':
      return <PromptSettings />;
    case 'skill':
      return <SkillSettings workspaceId={workspaceId} />;
    case 'aiProviders':
      return <AIProviderInstallSettings onOpenCodexAccounts={onOpenCodexAccounts} />;
    case 'codex':
      return <CodexAccountsSettings onChanged={onSettingsChanged} />;
    case 'ai-provider-env':
      return <ACPSettings />;
    case 'ai-provider-defaults':
      return <AIProviderDefaultsSettings />;
    case 'ai-provider-roles':
      return <AIProviderRoleSettings />;
    case 'lark':
      return <LarkSettings />;
    case 'wechat':
      return <WeChatSettings />;
    case 'storage':
      return <DataManagementSettings onHistoryChanged={onSettingsChanged} />;
    case 'proxy':
      return <AIProviderProxySettings />;
    case 'apns':
      return <APNSSettings />;
    case 'logs':
      return <LogsSettings />;
  }
}
