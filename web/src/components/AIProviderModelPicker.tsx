import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useIsMobile } from '../hooks/useIsMobile';
import type { ACPThoughtLevel, AIProviderInfo, ModelInfoACP } from '../types';
import { splitFavoriteModels } from '../utils/aiProviderPrefs';
import { isImageUrl, resolveIconSrc } from '../utils/url';
import { ConfigurationIcon } from './ComposerIcons';

interface SelectionProps {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  emptyLabel?: string;
  valueLabel?: string;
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

function ConfigurationPicker({ id, label, value, onChange, disabled, kind, groups, emptyLabel, valueLabel }: SelectionProps & {
  kind: 'aiProvider' | 'model' | 'thought';
  groups: PickerGroup[];
}) {
  const [open, setOpen] = useState(false);
  const options = groups.flatMap(group => group.options);
  const selected = options.find(item => item.value === value);
  const defaults = emptyLabel !== undefined ? [{ value: '', label: emptyLabel }] : [];
  if (defaults.length && value && !selected) defaults.push({ value, label: valueLabel || value });
  const optionGroups: PickerGroup[] = defaults.length ? [{ options: defaults }, ...groups] : groups;
  const canChoose = !disabled && (options.length > 0 || defaults.length > 0);
  const isOpen = open && canChoose;
  const isMobile = useIsMobile();
  const menuId = useId();
  const valueId = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusMenuOnOpen = useRef(false);
  const displayValue = valueLabel || selected?.label || value || emptyLabel || label;

  const closeAndFocus = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    if (!isOpen) return;
    const picker = pickerRef.current;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    const formField = trigger?.closest('.form-picker-field');
    const dialog = formField?.closest('[role="dialog"]');

    const positionMenu = () => {
      if (!trigger || !menu || isMobile) return;
      // Fixed positioning lets the same menu open inside scrollable dialogs.
      const { left, top, bottom, width } = trigger.getBoundingClientRect();
      const gap = 8;
      const viewportMargin = 12;
      const dialogBounds = dialog?.getBoundingClientRect();
      const above = top - (dialogBounds?.top ?? 0) - gap - viewportMargin;
      const below = (dialogBounds?.bottom ?? window.innerHeight) - bottom - gap - viewportMargin;
      if (formField) menu.style.width = `${Math.min(Math.max(width, 220), window.innerWidth - viewportMargin * 2)}px`;
      const menuHeight = Math.min(320, menu.scrollHeight);
      const openAbove = formField ? below < menuHeight && above > below : above >= menuHeight || above >= below;
      menu.style.left = `${Math.max(viewportMargin, Math.min(left, window.innerWidth - menu.offsetWidth - viewportMargin))}px`;
      menu.style.top = openAbove ? 'auto' : `${bottom + gap}px`;
      menu.style.bottom = openAbove ? `${window.innerHeight - top + gap}px` : 'auto';
      menu.style.maxHeight = `${Math.min(320, openAbove ? above : below)}px`;
    };

    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !picker?.contains(event.target)) setOpen(false);
    };
    const handleScroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || !trigger || !target.contains(trigger)) return;
      if (formField && target instanceof Element) {
        const bounds = target.getBoundingClientRect();
        const anchor = trigger.getBoundingClientRect();
        if (anchor.bottom > bounds.top && anchor.top < bounds.bottom) {
          positionMenu();
          return;
        }
      }
      setOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger?.focus({ preventScroll: true });
    };

    positionMenu();
    if (focusMenuOnOpen.current) {
      focusMenuOnOpen.current = false;
      const active = menu?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
      (active ?? menu?.querySelector('button'))?.focus();
    }
    window.addEventListener('resize', positionMenu);
    document.addEventListener('pointerdown', dismissOutside);
    if (!isMobile) document.addEventListener('scroll', handleScroll, true);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      window.removeEventListener('resize', positionMenu);
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [isOpen, isMobile]);

  const moveOptionFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = items.findIndex(item => item === event.target);
    const last = items.length - 1;
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = last; break;
      case 'ArrowUp': next = index <= 0 ? last : index - 1; break;
      default: next = index === last ? 0 : index + 1;
    }
    event.preventDefault();
    items[next]?.focus();
  };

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

  const items = isOpen && optionGroups.filter(group => group.options.length > 0).map(group => (
    <div key={group.label ?? group.options[0].value}>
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
        id={id}
        ref={triggerRef}
        type="button"
        className="model-tag"
        aria-label={label}
        aria-describedby={valueId}
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
        data-placeholder={(!value && emptyLabel !== undefined) || undefined}
        disabled={!canChoose}
        onClick={event => {
          focusMenuOnOpen.current = event.detail === 0;
          setOpen(current => !current);
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          if (isOpen) {
            menuRef.current?.querySelector('button')?.focus();
          } else {
            focusMenuOnOpen.current = true;
            setOpen(true);
          }
        }}
      >
        {kind === 'aiProvider' ? <PickerAIProviderIcon url={selected?.iconUrl} /> : <ConfigurationIcon kind={kind} />}
        <span id={valueId}>{displayValue}</span>
        <span className="dropdown-chevron" aria-hidden="true" />
      </button>
      {isOpen && (isMobile ? (
        <div className="mobile-dropdown-overlay" onClick={event => { if (event.target === event.currentTarget) closeAndFocus(); }}>
          <div className="mobile-dropdown-sheet" ref={menuRef} id={menuId} onKeyDown={moveOptionFocus}>{items}</div>
        </div>
      ) : (
        <div className="model-dropdown configuration-picker-menu" ref={menuRef} id={menuId} onKeyDown={moveOptionFocus}>{items}</div>
      ))}
    </div>
  );
}

export function AIProviderPicker({ aiProviders, ...props }: SelectionProps & { aiProviders: AIProviderInfo[] }) {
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

export function ThoughtLevelPicker({ levels, emptyLabel, ...props }: SelectionProps & { levels: ACPThoughtLevel[] }) {
  const { t } = useTranslation();
  const options = levels.map(level => ({ value: level.id, label: level.name || level.id, description: level.description }));
  return <ConfigurationPicker {...props} emptyLabel={emptyLabel ?? t('common.default')} kind="thought" groups={[{ options }]} />;
}
