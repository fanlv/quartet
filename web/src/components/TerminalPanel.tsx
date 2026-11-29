import { useState, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useTerminal } from '../hooks/useTerminal';
import type { TerminalTarget } from '../types/terminal';
import { TerminalIcon } from './TerminalIcon';
import '@xterm/xterm/css/xterm.css';
import './TerminalPanel.css';

const shortcuts = [
  { label: 'Ctrl+C', name: 'interrupt', data: '\x03' },
  { label: 'Tab', name: 'tab', data: '\t' },
  { label: 'Esc', name: 'escape', data: '\x1b' },
  { label: '↑', name: 'up', arrow: 'A' },
  { label: '↓', name: 'down', arrow: 'B' },
  { label: '←', name: 'left', arrow: 'D' },
  { label: '→', name: 'right', arrow: 'C' },
] as const;

export default function TerminalPanel({ target, workdir, language, embedded, fontSize, screenReaderMode, onClose }: {
  target: TerminalTarget;
  workdir?: string;
  language?: 'zh' | 'en';
  embedded?: boolean;
  fontSize?: number;
  screenReaderMode?: boolean;
  onClose?: () => void;
}) {
  const { t } = useTranslation(undefined, { lng: language });
  const { host, terminal, state, size, restart } = useTerminal(target, fontSize, screenReaderMode);
  const [clipboardError, setClipboardError] = useState('');
  const directory = state.workdir || workdir;
  const pathSplit = directory ? Math.max(directory.lastIndexOf('/'), directory.lastIndexOf('\\')) + 1 : 0;
  const directoryName = directory?.slice(pathSplit);
  const connected = state.phase === 'ready';
  const status = state.phase === 'closed' && state.exitCode !== undefined
    ? t('terminal.exited', { code: state.exitCode })
    : t(`terminal.${state.phase}`);

  function keepKeyboard(event: PointerEvent<HTMLButtonElement>) {
    if (document.activeElement === terminal.current?.textarea) event.preventDefault();
  }

  async function paste() {
    const active = terminal.current;
    try {
      const text = await navigator.clipboard.readText();
      if (active === terminal.current && active) {
        active.paste(text);
        active.focus();
      }
      setClipboardError('');
    } catch (error) {
      setClipboardError(String(error));
    }
  }

  return (
    <section className="terminal-panel" aria-label={t('terminal.title')}>
      <header className="terminal-titlebar">
        <span className="terminal-mark"><TerminalIcon /></span>
        <div className="terminal-location">
          {!embedded && <h2>{t('terminal.title')}</h2>}
          {directory && (
            <code title={directory} dir="ltr">
              <span>{directoryName ? directory.slice(0, pathSplit) : directory}</span>
              {directoryName && <strong>{directoryName}</strong>}
            </code>
          )}
        </div>
        <span className="terminal-status" role="status" data-phase={state.phase}>{status}</span>
        {connected && typeof navigator.clipboard?.readText === 'function' && (
          <button
            type="button"
            className="terminal-icon-button"
            title={t('terminal.paste')}
            aria-label={t('terminal.paste')}
            onPointerDown={keepKeyboard}
            onClick={() => void paste()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 5H6a2 2 0 0 0-2 2v13h16V7a2 2 0 0 0-2-2h-3M8 12h8m-8 4h5" />
              <rect x="9" y="3" width="6" height="4" rx="1" />
            </svg>
          </button>
        )}
        {state.phase === 'closed' && (
          <button
            type="button"
            className="terminal-icon-button terminal-restart"
            title={t('terminal.newSession')}
            aria-label={t('terminal.newSession')}
            onClick={() => { setClipboardError(''); restart(); }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M20 7v5h-5M4.5 11a8 8 0 1 1 2 6.5M20 12l-2-3" />
            </svg>
          </button>
        )}
        {onClose && (
          <button type="button" className="terminal-icon-button" title={t('common.close')} aria-label={t('common.close')} onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        )}
      </header>

      <div className="terminal-output" aria-label={t('terminal.output')}>
        <div ref={host} className="terminal-emulator" data-testid="terminal-emulator" />
        {state.phase === 'connecting' && (
          <div className="terminal-starting" aria-hidden="true">
            <span className="terminal-starting-spinner" />
            {status}
          </div>
        )}
      </div>

      {(state.error || clipboardError) && (
        <details className="terminal-error" open>
          <summary>{state.error ? t('terminal.error') : t('terminal.pasteError')}</summary>
          <pre tabIndex={0}>{state.error || clipboardError}</pre>
        </details>
      )}

      <footer className="terminal-toolbar">
        <div className="terminal-keys" role="group" aria-label={t('terminal.keys')}>
          <button type="button" className="terminal-key terminal-keyboard" disabled={!connected} title={t('terminal.keyboard')} aria-label={t('terminal.keyboard')} onClick={() => terminal.current?.focus()}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2.5" y="5.5" width="19" height="13" rx="2" />
              <path d="M6.5 10h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M7 14h10" />
            </svg>
          </button>
          {shortcuts.map((key) => (
            <button
              key={key.name}
              type="button"
              className="terminal-key"
              title={t(`terminal.key.${key.name}`)}
              aria-label={t(`terminal.key.${key.name}`)}
              disabled={!connected}
              onPointerDown={keepKeyboard}
              onClick={() => {
                const current = terminal.current;
                if (!current) return;
                const data = 'data' in key ? key.data : `\x1b${current.modes.applicationCursorKeysMode ? 'O' : '['}${key.arrow}`;
                current.input(data, true);
              }}
            >{key.label}</button>
          ))}
        </div>
        {size && state.shell && <span className="terminal-grid">{state.shell}<span aria-hidden="true"> · </span>{size.cols}×{size.rows}</span>}
      </footer>
    </section>
  );
}
