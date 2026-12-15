import type { ComponentPropsWithoutRef } from 'react';
import './RefreshButton.css';

export function RefreshIcon() {
  return (
    <svg className="refresh-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19.5 5.5V11H14m5.5 0a7.75 7.75 0 1 0-.4 4.45" />
    </svg>
  );
}

type RefreshButtonProps = Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'type'> & {
  label: string;
  showLabel?: boolean;
  compact?: boolean;
  loading?: boolean;
};

export function RefreshButton({ label, showLabel, compact, loading, className, ...props }: RefreshButtonProps) {
  const classes = ['refresh-button', showLabel && 'refresh-button-labeled', compact && 'refresh-button-compact', className];
  return (
    <button
      {...props}
      type="button"
      className={classes.filter(Boolean).join(' ')}
      aria-label={label}
      aria-busy={loading || undefined}
      title={label}
    >
      <RefreshIcon />
      {showLabel && <span className="refresh-button-label">{label}</span>}
    </button>
  );
}
