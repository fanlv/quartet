import { useEffect, useId, useRef, type ReactNode } from 'react';
import './FileMention.css';

export interface MentionPickerControls {
  listId?: string;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onClose: () => void;
}

interface MentionOption {
  id: string;
  name: string;
  description?: string;
  title?: string;
  icon: ReactNode;
  onSelect: () => void;
}

export function MentionPicker({
  listId, activeIndex, onActiveIndexChange, onClose, trigger, title, options, busy, status, error,
}: MentionPickerControls & {
  trigger: '#' | '@';
  title: string;
  options: MentionOption[];
  busy?: boolean;
  status: string;
  error?: { title: string; detail: string };
}) {
  const fallbackId = useId();
  const id = listId ?? fallbackId;
  const selectedIndex = options.length ? Math.min(Math.max(activeIndex, 0), options.length - 1) : -1;
  const selectedId = options[selectedIndex]?.id;
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeIndex !== selectedIndex) onActiveIndexChange(selectedIndex);
  }, [activeIndex, selectedIndex, onActiveIndexChange]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (!popupRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [onClose]);

  useEffect(() => {
    if (!selectedId) return;
    const list = listRef.current;
    const item = list?.children[selectedIndex];
    if (!list || !item) return;
    const row = item.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (row.top < viewport.top || row.bottom > viewport.bottom) {
      list.scrollTop += row.top < viewport.top ? row.top - viewport.top : row.bottom - viewport.bottom;
    }
  }, [selectedId, selectedIndex]);

  return (
    <div className="file-mention-popup" ref={popupRef}>
      <div className="file-mention-header" id={`${id}-title`}>
        <span className="file-mention-at" aria-hidden="true">{trigger}</span>
        {title}
      </div>
      <div className="file-mention-body">
        <div id={id} ref={listRef} role="listbox" aria-labelledby={`${id}-title`} aria-busy={busy}>
          {options.map((option, index) => (
            <button key={option.id} id={`${id}-option-${index}`} type="button" tabIndex={-1} role="option"
              aria-selected={index === selectedIndex} className="file-mention-item" title={option.title}
              onMouseEnter={() => onActiveIndexChange(index)} onMouseDown={event => event.preventDefault()}
              onClick={option.onSelect}>
              {option.icon}
              <span className="file-mention-info">
                <span className="file-mention-name">{option.name}</span>
                {option.description && <span className="file-mention-dir">{option.description}</span>}
              </span>
              <svg className="file-mention-enter" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13 3.5v3.25A2.25 2.25 0 0 1 10.75 9H3.5m3-3-3 3 3 3" />
              </svg>
            </button>
          ))}
        </div>
        {error ? (
          <div className="file-mention-status file-mention-error" role="alert">
            <strong>{error.title}</strong>
            <div>{error.detail}</div>
          </div>
        ) : options.length === 0 && <div className="file-mention-status" role="status">{status}</div>}
      </div>
    </div>
  );
}
