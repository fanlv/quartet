import type { KeyboardEvent } from 'react';

interface SettingsSubTab<T extends string> {
  key: T;
  label: string;
}

interface SettingsSubTabsProps<T extends string> {
  activeTab: T;
  ariaLabel: string;
  onSelect: (tab: T) => void;
  panelId: string;
  tabs: SettingsSubTab<T>[];
}

export function SettingsSubTabs<T extends string>({
  activeTab,
  ariaLabel,
  onSelect,
  panelId,
  tabs,
}: SettingsSubTabsProps<T>) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowLeft': nextIndex = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': nextIndex = (index + 1) % tabs.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    document.getElementById(`${panelId}-${tabs[nextIndex].key}`)?.focus();
  };

  return (
    <div className="settings-subtabs" role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab, index) => (
        <button
          key={tab.key}
          id={`${panelId}-${tab.key}`}
          type="button"
          role="tab"
          aria-controls={panelId}
          aria-selected={activeTab === tab.key}
          tabIndex={activeTab === tab.key ? 0 : -1}
          className={`settings-subtab ${activeTab === tab.key ? 'active' : ''}`}
          onClick={() => onSelect(tab.key)}
          onKeyDown={(event) => handleKeyDown(event, index)}
          data-settings-subtab={tab.key}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}
