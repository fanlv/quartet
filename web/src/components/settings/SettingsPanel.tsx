import type { ReactElement } from 'react';
import { GeneralSettings } from './GeneralSettings';
import { AccountSettings } from './AccountSettings';
import { UserManagement } from './UserManagement';
import { RoleManagement } from './RoleManagement';
import { EinoSettings } from './EinoSettings';
import { PromptSettings } from './PromptSettings';
import { SkillSettings } from './SkillSettings';
import { AgentInstallSettings } from './AgentInstallSettings';
import { CodexAccountsSettings } from './CodexAccountsSettings';
import { ACPSettings } from './ACPSettings';
import { AgentDefaultsSettings } from './AgentDefaultsSettings';
import { AgentRoleSettings } from './AgentRoleSettings';
import { LarkSettings } from './LarkSettings';
import { WeChatSettings } from './WeChatSettings';
import { WorkspacesSettings } from './WorkspacesSettings';
import { LogsSettings } from './LogsSettings';
import { DataManagementSettings } from './DataManagementSettings';
import { APNSSettings } from './APNSSettings';
import { AgentProxySettings } from './AgentProxySettings';
import { MessagePresetSettings } from './MessagePresetSettings';
import type { SettingsTab } from './Settings';
import './WeChatSettings.css';
import './AuthManagement.css';

interface SettingsPanelProps {
  activeTab: SettingsTab;
  workspaceId?: string;
  onSettingsChanged?: () => void;
  onMessagePresetsDirtyChange: (dirty: boolean) => void;
  onOpenCodexAccounts: () => void;
}

export function SettingsPanel({
  activeTab, workspaceId, onSettingsChanged, onMessagePresetsDirtyChange, onOpenCodexAccounts,
}: SettingsPanelProps): ReactElement {
  switch (activeTab) {
    case 'general':
      return <GeneralSettings onSettingsChanged={onSettingsChanged} />;
    case 'workspace':
      return <WorkspacesSettings />;
    case 'message-presets':
      return <MessagePresetSettings onDirtyChange={onMessagePresetsDirtyChange} />;
    case 'account':
      return <AccountSettings />;
    case 'users':
      return <UserManagement />;
    case 'roles':
      return <RoleManagement />;
    case 'eino':
      return <EinoSettings />;
    case 'prompt':
      return <PromptSettings />;
    case 'skill':
      return <SkillSettings workspaceId={workspaceId} />;
    case 'agents':
      return <AgentInstallSettings onOpenCodexAccounts={onOpenCodexAccounts} />;
    case 'codex':
      return <CodexAccountsSettings onChanged={onSettingsChanged} />;
    case 'agent-env':
      return <ACPSettings />;
    case 'agent-defaults':
      return <AgentDefaultsSettings />;
    case 'agent-roles':
      return <AgentRoleSettings />;
    case 'lark':
      return <LarkSettings />;
    case 'wechat':
      return <WeChatSettings />;
    case 'storage':
      return <DataManagementSettings onHistoryChanged={onSettingsChanged} />;
    case 'proxy':
      return <AgentProxySettings />;
    case 'apns':
      return <APNSSettings />;
    case 'logs':
      return <LogsSettings />;
  }
}
