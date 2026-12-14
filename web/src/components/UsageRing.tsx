import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../utils/clipboard';
import { showToast } from '../utils/toast';
import './UsageRing.css';

type TipPlacement = 'top' | 'bottom';

export function HoverTip({ tip, children, ariaLabel, onActivate, placement = 'top' }: {
  tip: ReactNode;
  children: ReactNode;
  ariaLabel?: string;
  onActivate?: () => void;
  placement?: TipPlacement;
}) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState({ left: 0, top: 0, arrowOffset: 0 });
  const ref = useRef<HTMLButtonElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const tipId = useId();
  const visible = hover || pinned;

  const updatePos = useCallback(() => {
    const anchor = ref.current;
    const tooltip = tipRef.current;
    if (!anchor || !tooltip) return;
    const box = anchor.getBoundingClientRect();
    const center = box.left + box.width / 2;
    const inset = tooltip.getBoundingClientRect().width / 2 + 8;
    const left = Math.max(inset, Math.min(center, document.documentElement.clientWidth - inset));
    const top = placement === 'bottom' ? box.bottom + 6 : box.top - 6;
    setPos({ left, top, arrowOffset: center - left });
  }, [placement]);

  useLayoutEffect(() => {
    if (!visible) return;
    updatePos();
    window.addEventListener('scroll', updatePos, true);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('scroll', updatePos, true);
      window.removeEventListener('resize', updatePos);
    };
  }, [visible, updatePos, tip]);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setPinned(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [pinned]);

  return (
    <button
      type="button"
      ref={ref}
      className="usage-tip-anchor"
      aria-label={ariaLabel}
      aria-describedby={visible ? tipId : undefined}
      onClick={() => {
        setPinned((value) => !value);
        onActivate?.();
      }}
      onBlur={() => setPinned(false)}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          setPinned(false);
          setHover(false);
        }
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {children}
      {visible && createPortal(
        <span
          ref={tipRef}
          id={tipId}
          className="usage-ring-tip"
          role="tooltip"
          data-placement={placement}
          style={{ left: pos.left, top: pos.top, '--usage-tip-arrow-offset': `${pos.arrowOffset}px` } as CSSProperties}
        >
          {tip}
        </span>,
        ref.current?.closest('dialog[open]') ?? document.body,
      )}
    </button>
  );
}

export function UsageErrorTip({ message, label, placement }: { message: string; label: string; placement?: TipPlacement }) {
  const { t } = useTranslation();
  return (
    <HoverTip
      tip={<span className="usage-error-detail">{message}</span>}
      ariaLabel={label}
      placement={placement}
      onActivate={() => {
        void copyToClipboard(message)
          .then(() => showToast(t('common.copySuccess')))
          .catch(() => showToast(t('common.copyFailed')));
      }}
    >
      <span className="usage-inline-error" aria-hidden="true">!</span>
    </HoverTip>
  );
}

const size = 20;
const stroke = 3;
const center = size / 2;
const radius = (size - stroke) / 2;

export function UsageRing({ percent, label = '', icon, title, ariaLabel, caption, tone, labelOutside, placement }: {
  percent?: number;
  label?: string;
  icon?: ReactNode;
  title: ReactNode;
  ariaLabel?: string;
  caption?: string;
  tone?: 'credit' | 'credit-empty' | 'pct-lo' | 'pct-mid' | 'pct-hi';
  labelOutside?: boolean;
  placement?: TipPlacement;
}) {
  const used = Math.max(0, Math.min(100, percent ?? 0));
  const color = tone ?? (used >= 80 ? 'pct-hi' : used >= 50 ? 'pct-mid' : 'pct-lo');

  return (
    <HoverTip tip={title} ariaLabel={ariaLabel ?? (typeof title === 'string' ? title : undefined)} placement={placement}>
      <span className={`usage-ring ${color}${labelOutside ? ' usage-ring-label-outside' : ''}`}>
        <svg viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <circle className="usage-ring-track" cx={center} cy={center} r={radius} strokeWidth={stroke} fill="none" />
          {used > 0 && (
            <circle
              className="usage-ring-arc"
              cx={center}
              cy={center}
              r={radius}
              strokeWidth={stroke}
              fill="none"
              pathLength={100}
              strokeDasharray={100}
              strokeDashoffset={100 - used}
              strokeLinecap="round"
              transform={`rotate(-90 ${center} ${center})`}
            />
          )}
          {icon ? (
            <svg className="usage-ring-icon" x="5" y="5" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {icon}
            </svg>
          ) : !labelOutside && (
            <text
              className="usage-ring-label"
              x={center}
              y={center}
              dominantBaseline="central"
              textAnchor="middle"
              textLength={label.length > 2 ? 13 : undefined}
              lengthAdjust="spacingAndGlyphs"
            >{label}</text>
          )}
        </svg>
        {labelOutside && <span className="usage-ring-label">{label}</span>}
        {caption && <span className="usage-ring-caption">{caption}</span>}
      </span>
    </HoverTip>
  );
}
