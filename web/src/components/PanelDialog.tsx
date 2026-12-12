import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import './PanelDialog.css';

interface PanelDialogProps {
  title: string;
  onClose: () => void;
  onEscape?: () => void;
  headerActions?: ReactNode;
  children: ReactNode;
  testId?: string;
  className?: string;
}

export function PanelDialog({ title, onClose, onEscape = onClose, headerActions, children, testId, className }: PanelDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const pressedBackdropRef = useRef(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useLayoutEffect(() => {
    const previousFocus = document.activeElement;
    modalRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const viewport = window.visualViewport;
    const overlay = overlayRef.current;
    if (!viewport || !overlay) return;
    let scrollTimer: number | undefined;

    const sync = () => {
      const keyboardVisible = window.innerHeight - viewport.height > 100;
      setKeyboardOpen(keyboardVisible);
      if (keyboardVisible) {
        overlay.style.setProperty('--panel-viewport-height', `${viewport.height - 20}px`);
        overlay.style.setProperty('--panel-viewport-top', `${viewport.offsetTop + 10}px`);
      } else {
        overlay.style.removeProperty('--panel-viewport-height');
        overlay.style.removeProperty('--panel-viewport-top');
      }
      return keyboardVisible;
    };
    const handleResize = () => {
      window.clearTimeout(scrollTimer);
      const keyboardVisible = sync();
      const focused = document.activeElement;
      if (keyboardVisible && focused instanceof HTMLElement &&
          focused.matches('input, textarea, select') && overlay.contains(focused)) {
        scrollTimer = window.setTimeout(() => {
          focused.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 120);
      }
    };
    viewport.addEventListener('resize', handleResize);
    viewport.addEventListener('scroll', sync);
    sync();
    return () => {
      window.clearTimeout(scrollTimer);
      viewport.removeEventListener('resize', handleResize);
      viewport.removeEventListener('scroll', sync);
    };
  }, []);

  return (
    <div
      className="panel-dialog-overlay"
      ref={overlayRef}
      data-keyboard-open={keyboardOpen || undefined}
      data-testid={testId && `${testId}-overlay`}
      onPointerDown={(event) => { pressedBackdropRef.current = event.target === event.currentTarget; }}
      onClick={(event) => {
        // Selecting text can start inside the dialog and release over the backdrop.
        if (pressedBackdropRef.current && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={className ? `panel-dialog ${className}` : 'panel-dialog'}
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId && `${testId}-modal`}
        onKeyDown={(event) => {
          if (event.defaultPrevented || !(event.target instanceof Element)) return;
          if (event.target.closest('dialog, [role="dialog"]') !== event.currentTarget) return;
          if (event.key === 'Escape' && !event.target.closest('select:is(:open)')) {
            event.stopPropagation();
            onEscape();
          }
          if (event.key === 'Tab') {
            const selector = 'button, a[href], input, select, textarea, summary, iframe, [tabindex]';
            const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(selector))
              .filter((control) => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length > 0);
            const first = controls[0];
            const last = controls[controls.length - 1];
            if (event.shiftKey && (event.target === first || event.target === event.currentTarget)) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && event.target === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <header className="panel-dialog-header">
          <h2 className="panel-dialog-title" id={titleId}>{title}</h2>
          <div className="panel-dialog-actions">
            {headerActions}
            <button
              type="button"
              className="panel-dialog-action panel-dialog-close"
              aria-label={t('common.close')}
              onClick={onClose}
              data-testid={testId && `${testId}-close-button`}
            >
              ×
            </button>
          </div>
        </header>
        {children}
      </div>
    </div>
  );
}
