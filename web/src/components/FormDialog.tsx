import { useId, useLayoutEffect, useRef, type FormEventHandler, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { TimerIcon } from './TimerPresentation';
import './TimerControls.css';
import './FormControls.css';
import './FormDialog.css';

export function FormDialog({ title, busy = false, onClose, onSubmit, children, actions, compact, descriptionId, initialFocus }: {
  title: string;
  busy?: boolean;
  onClose: () => void;
  onSubmit: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  descriptionId?: string;
  initialFocus?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const backdropPressed = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [initialFocus]);

  useLayoutEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [title]);

  return (
    <dialog
      ref={ref}
      className="form-dialog"
      data-compact={compact || undefined}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
      onPointerDown={event => { backdropPressed.current = event.target === event.currentTarget; }}
      onClick={event => {
        if (!busy && backdropPressed.current && event.target === event.currentTarget) onClose();
      }}
    >
      <form className="form-dialog-form" onSubmit={onSubmit} aria-busy={busy}>
        <header className="form-dialog-header">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="timer-button timer-button-icon timer-button-quiet" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
            <TimerIcon name="close" />
          </button>
        </header>
        <div ref={bodyRef} className="form-dialog-body">{children}</div>
        {actions && <footer className="form-dialog-footer">{actions}</footer>}
      </form>
    </dialog>
  );
}
