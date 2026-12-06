import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsMobile } from '../hooks/useIsMobile';
import type { AIProviderInfo, ModelInfoACP } from '../types';
import { splitFavoriteModels } from '../utils/aiProviderPrefs';
import { isImageUrl, resolveIconSrc } from '../utils/url';
import { ConfigurationIcon } from './ComposerIcons';

interface SelectionProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

interface PickerOption {
  value: string;
  label: string;
  iconUrl?: string;
  description?: string;
}

interface PickerGroup {
  label?: string;
  options: PickerOption[];
}

function PickerAIProviderIcon({ url, inMenu = false }: { url?: string; inMenu?: boolean }) {
  if (!url) return inMenu ? <span className="model-dropdown-icon-placeholder" aria-hidden="true" /> : null;
  const prefix = inMenu ? 'model-dropdown' : 'model-tag';
  return isImageUrl(url)
    ? <img className={`${prefix}-icon`} src={resolveIconSrc(url)} alt="" referrerPolicy="no-referrer" />
    : <span className={`${prefix}-emoji`} aria-hidden="true">{url}</span>;
}

function ConfigurationPicker({ label, value, onChange, disabled, kind, groups, valueLabel }: SelectionProps & {
  kind: 'aiProvider' | 'model';
  groups: PickerGroup[];
  valueLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const options = groups.flatMap(group => group.options);
  const canChoose = !disabled && options.length > 0;
  const isOpen = open && canChoose;
  const isMobile = useIsMobile();
  const menuId = useId();
  const valueId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selected = options.find(item => item.value === value);
  const displayValue = valueLabel || selected?.label || value || label;

  const closeAndFocus = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    const picker = pickerRef.current;
    const trigger = triggerRef.current;
    const menu = menuRef.current;

    const positionMenu = () => {
      if (!trigger || !menu) return;
      // Fixed positioning lets the same menu open inside scrollable dialogs.
      const { left, top, bottom } = trigger.getBoundingClientRect();
      const gap = 8;
      const viewportMargin = 12;
      const above = top - gap - viewportMargin;
      const below = window.innerHeight - bottom - gap - viewportMargin;
      const openAbove = above >= Math.min(320, menu.scrollHeight) || above >= below;
      menu.style.left = `${Math.max(viewportMargin, Math.min(left, window.innerWidth - menu.offsetWidth - viewportMargin))}px`;
      menu.style.top = openAbove ? 'auto' : `${bottom + gap}px`;
      menu.style.bottom = openAbove ? `${window.innerHeight - top + gap}px` : 'auto';
      menu.style.maxHeight = `${Math.min(320, openAbove ? above : below)}px`;
    };

    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker?.contains(event.target)) setOpen(false);
    };
    const dismissOnScroll = (event: Event) => {
      if (event.target instanceof Node && trigger && event.target.contains(trigger)) setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger?.focus({ preventScroll: true });
    };

    positionMenu();
    window.addEventListener('resize', positionMenu);
    document.addEventListener('pointerdown', dismissOutside);
    if (!isMobile) document.addEventListener('scroll', dismissOnScroll, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      window.removeEventListener('resize', positionMenu);
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('scroll', dismissOnScroll, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [isOpen, isMobile]);

  const renderOption = (option: PickerOption) => {
    const active = value === option.value;
    return (
      <button
        key={option.value}
        type="button"
        className={`model-dropdown-item${active ? ' active' : ''}`}
        aria-pressed={active}
        onClick={() => { onChange(option.value); closeAndFocus(); }}
      >
        {kind === 'aiProvider' && <PickerAIProviderIcon url={option.iconUrl} inMenu />}
        <span className="model-dropdown-info">
          <span className="model-dropdown-name">{option.label}</span>
          {option.description && <span className="model-dropdown-provider">{option.description}</span>}
        </span>
        {active && (
          <svg className="model-dropdown-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M20 6L9 17l-5-5" />
          </svg>
        )}
      </button>
    );
  };

  const items = isOpen && groups.map(group => (
    <div key={group.label ?? ''}>
      {group.label && <div className="model-dropdown-group-label">{group.label}</div>}
      {group.options.map(renderOption)}
    </div>
  ));

  return (
    <div
      className="chat-model-selector"
      ref={pickerRef}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="model-tag"
        aria-label={label}
        aria-describedby={valueId}
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        disabled={!canChoose}
        onClick={() => setOpen(current => !current)}
      >
        {kind === 'model' ? <ConfigurationIcon kind="model" /> : <PickerAIProviderIcon url={selected?.iconUrl} />}
        <span id={valueId}>{displayValue}</span>
        <span className="dropdown-chevron" aria-hidden="true" />
      </button>
      {isOpen && (isMobile ? (
        <div className="mobile-dropdown-overlay" onClick={event => { if (event.target === event.currentTarget) closeAndFocus(); }}>
          <div className="mobile-dropdown-sheet" id={menuId}>{items}</div>
        </div>
      ) : (
        <div className="model-dropdown configuration-picker-menu" ref={menuRef} id={menuId}>{items}</div>
      ))}
    </div>
  );
}

export function AIProviderPicker({ aiProviders, ...props }: SelectionProps & { aiProviders: AIProviderInfo[]; valueLabel?: string }) {
  const options = aiProviders.map(aiProvider => ({
    value: aiProvider.ai_provider_id || aiProvider.type,
    label: aiProvider.display_name || aiProvider.ai_provider_id || aiProvider.type,
    iconUrl: aiProvider.icon_url,
  }));
  return <ConfigurationPicker {...props} kind="aiProvider" groups={[{ options }]} />;
}

export function ModelPicker({ models, favoriteIds, ...props }: SelectionProps & { models: ModelInfoACP[]; favoriteIds?: string[] }) {
  const { t } = useTranslation();
  const { favorites, rest } = splitFavoriteModels(models, favoriteIds);
  const toOption = (model: ModelInfoACP): PickerOption => ({
    value: model.modelId,
    label: model.name || model.modelId,
    description: model.description,
  });
  const groups: PickerGroup[] = favorites.length ? [{ label: t('chat.favoriteModels'), options: favorites.map(toOption) }] : [];
  if (rest.length) groups.push({ label: favorites.length ? t('chat.otherModels') : undefined, options: rest.map(toOption) });
  return <ConfigurationPicker {...props} kind="model" groups={groups} />;
}
