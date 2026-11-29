import { lazy, Suspense, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { TerminalTarget } from '../types/terminal';
import './TerminalPanel.css';

const TerminalPanel = lazy(() => import('./TerminalPanel'));

export function TerminalDialog({ target, workdir, onClose }: {
  target: TerminalTarget;
  workdir?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const viewport = window.visualViewport;
    const resize = () => {
      dialog.style.setProperty('--terminal-viewport-height', `${viewport?.height ?? window.innerHeight}px`);
      dialog.style.setProperty('--terminal-viewport-top', `${viewport?.offsetTop ?? 0}px`);
    };
    resize();
    dialog.showModal();
    viewport?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize);
    window.addEventListener('resize', resize);
    return () => {
      viewport?.removeEventListener('resize', resize);
      viewport?.removeEventListener('scroll', resize);
      window.removeEventListener('resize', resize);
      dialog.close();
    };
  }, []);

  return createPortal(
    <dialog
      ref={ref}
      className="terminal-dialog"
      aria-label={t('terminal.title')}
      onCancel={(event) => {
        event.preventDefault();
        if (!ref.current?.querySelector('.xterm-helper-textarea:focus')) onClose();
      }}
    >
      <Suspense fallback={
        <div className="terminal-loading">
          <span role="status">{t('common.loading')}</span>
          <button type="button" onClick={onClose}>{t('common.close')}</button>
        </div>
      }>
        <TerminalPanel target={target} workdir={workdir} onClose={onClose} />
      </Suspense>
    </dialog>,
    document.body,
  );
}
