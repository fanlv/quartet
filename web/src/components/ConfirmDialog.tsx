import { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { FormDialog } from './FormDialog';

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({
  title, message, confirmLabel, cancelLabel, destructive, busy, onClose, onConfirm,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const cancelButton = useRef<HTMLButtonElement>(null);

  return (
    <FormDialog
      title={title}
      descriptionId={descriptionId}
      initialFocus={cancelButton}
      compact
      busy={busy}
      onClose={onClose}
      onSubmit={event => {
        event.preventDefault();
        if (!busy) void onConfirm();
      }}
      actions={
        <>
          <button type="button" className="timer-button" ref={cancelButton} disabled={busy} onClick={onClose}>
            {cancelLabel ?? t('common.cancel')}
          </button>
          <button type="submit" className={`timer-button ${destructive ? 'timer-button-destructive' : 'timer-button-primary'}`} disabled={busy}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="form-dialog-message" id={descriptionId}>{message}</p>
    </FormDialog>
  );
}
