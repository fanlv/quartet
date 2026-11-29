import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { TerminalServerMessage, TerminalSize, TerminalTarget, TerminalTicket } from '../types/terminal';

type TerminalState = {
  phase: 'connecting' | 'ready' | 'closed';
  workdir?: string;
  shell?: string;
  exitCode?: number;
  error?: string;
};

const endpoint = '/api/v1/terminal';
const frameSize = 16 * 1024;
const maxInputBuffer = 1024 * 1024;
const textEncoder = new TextEncoder();

function forwardTouchInput(term: Terminal, host: HTMLElement) {
  const textarea = term.textarea;
  if (!textarea) return;

  // Mobile keyboards can deliver committed text across several overlapping
  // key events. Use the DOM input events for text and Enter, in commit order.
  // xterm still handles composition and the terminal's other control keys.
  term.attachCustomKeyEventHandler((event) => {
    if (event.type === 'keyup' || event.isComposing) return true;
    const modified = event.ctrlKey || event.altKey || event.metaKey;
    if (!modified && event.type === 'keydown' && event.key === 'Backspace') {
      event.preventDefault();
      term.input('\x7f', true);
      return false;
    }
    if (event.keyCode === 229) return false;
    return modified || (event.key.length !== 1 && event.key !== 'Enter');
  });
  const onInput = (event: Event) => {
    const input = event as InputEvent;
    if (input.target !== textarea || input.isComposing) return;
    let data: string | null;
    switch (input.inputType) {
      case 'insertText':
        data = input.data;
        break;
      case 'insertLineBreak':
      case 'insertParagraph':
        data = '\r';
        textarea.value = '';
        break;
      case 'deleteContentBackward':
        data = '\x7f';
        break;
      default:
        return;
    }
    input.stopPropagation();
    if (data) term.input(data, true);
  };
  host.addEventListener('input', onInput, true);
  return () => host.removeEventListener('input', onInput, true);
}

export function useTerminal(target: TerminalTarget, fontSize?: number, screenReaderMode = false) {
  const { jobId, workspaceId, workdir } = target;
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<TerminalState>({ phase: 'connecting' });
  const [size, setSize] = useState<TerminalSize | null>(null);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const controller = new AbortController();
    const term = new Terminal({
      allowProposedApi: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: fontSize ?? (window.matchMedia('(max-width: 640px)').matches ? 13 : 14),
      lineHeight: 1.14,
      cursorStyle: 'bar',
      cursorBlink: true,
      scrollback: 5000,
      screenReaderMode,
      disableStdin: true,
      theme: {
        background: '#10181b',
        foreground: '#e6eeed',
        cursor: '#81e6bf',
        selectionBackground: '#31534d',
        black: '#253139',
        red: '#f4818e',
        green: '#8de0ad',
        yellow: '#efd083',
        blue: '#8cb9ff',
        magenta: '#d9a9f4',
        cyan: '#75dce3',
        white: '#d5e0e2',
        brightBlack: '#85989e',
        brightRed: '#ffa3ac',
        brightGreen: '#b3f5c9',
        brightYellow: '#ffe5a9',
        brightBlue: '#b4d2ff',
        brightMagenta: '#e8c6fb',
        brightCyan: '#a5f2f4',
        brightWhite: '#f6f9fa',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.parser.registerOscHandler(8, () => true);
    term.open(element);
    terminal.current = term;
    term.textarea?.setAttribute('enterkeyhint', 'send');
    const disposeTouchInput = window.matchMedia('(any-pointer: coarse)').matches
      ? forwardTouchInput(term, element)
      : undefined;
    setState({ phase: 'connecting' });
    setSize(null);

    let socket: WebSocket | undefined;
    let ready = false;
    const closeSocket = () => {
      controller.abort();
      socket?.close();
    };
    const finish = (result: { error?: string; exitCode?: number }) => {
      clearTimeout(connectTimeout);
      ready = false;
      term.options.disableStdin = true;
      setState((prev) => ({ ...prev, phase: 'closed', ...result }));
    };
    const refit = () => {
      const proposed = fit.proposeDimensions();
      if (proposed && element.clientWidth > 0 && element.clientHeight > 0) {
        term.resize(Math.min(proposed.cols, 512), Math.min(proposed.rows, 256));
      }
    };
    const sendSize = () => {
      const dimensions = { cols: term.cols, rows: term.rows };
      setSize(dimensions);
      if (ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(dimensions));
    };
    const sendInput = (data: Uint8Array<ArrayBuffer>) => {
      if (!ready || socket?.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount + data.byteLength > maxInputBuffer) {
        finish({ error: 'Terminal input buffer exceeded 1 MiB.' });
        closeSocket();
        return;
      }
      for (let offset = 0; offset < data.length; offset += frameSize) {
        socket.send(data.subarray(offset, offset + frameSize));
      }
    };
    term.onResize(sendSize);
    term.onData((data) => sendInput(textEncoder.encode(data)));
    term.onBinary((data) => sendInput(Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    const observer = new ResizeObserver(refit);
    observer.observe(element);

    const onPageHide = () => {
      if (controller.signal.aborted) return;
      clearTimeout(connectTimeout);
      ready = false;
      term.options.disableStdin = true;
      setState((prev) => ({ ...prev, phase: 'closed' }));
      closeSocket();
    };
    window.addEventListener('pagehide', onPageHide);
    const connectTimeout = window.setTimeout(() => {
      finish({ error: `Terminal connection timed out. POST ${new URL(endpoint, window.location.href)}` });
      closeSocket();
    }, 15_000);

    async function connect() {
      try {
        refit();
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId, workspaceId, workdir, cols: term.cols, rows: term.rows }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`POST ${response.url} · HTTP ${response.status} ${response.statusText}\n${await response.text()}`);
        }
        const ticket = await response.json() as TerminalTicket;
        if (controller.signal.aborted) return;
        setState({ phase: 'connecting', workdir: ticket.workdir });

        const url = new URL(`${endpoint}/${encodeURIComponent(ticket.id)}`, window.location.href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(url);
        socket.binaryType = 'arraybuffer';
        socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
          if (controller.signal.aborted) return;
          if (event.data instanceof ArrayBuffer) {
            term.write(new Uint8Array(event.data), () => {
              if (socket?.readyState === WebSocket.OPEN) socket.send('ack');
            });
            return;
          }
          try {
            const message = JSON.parse(event.data) as TerminalServerMessage;
            switch (message.type) {
              case 'ready':
                clearTimeout(connectTimeout);
                ready = true;
                term.options.disableStdin = false;
                setState({ phase: 'ready', workdir: message.workdir, shell: message.shell });
                sendSize();
                if (window.matchMedia('(pointer: fine)').matches) term.focus();
                break;
              case 'exit':
                finish({ exitCode: message.exitCode });
                break;
              case 'error':
                finish({ error: message.message });
                break;
            }
          } catch (error) {
            finish({ error: String(error) });
            closeSocket();
          }
        };
        socket.onclose = (event) => {
          if (controller.signal.aborted) return;
          clearTimeout(connectTimeout);
          ready = false;
          term.options.disableStdin = true;
          setState((prev) => prev.phase === 'closed' ? prev : {
            ...prev,
            phase: 'closed',
            error: `WebSocket ${url.origin}${endpoint} · ${event.code}${event.reason ? ` · ${event.reason}` : ''}`,
          });
        };
      } catch (error) {
        if (!controller.signal.aborted) finish({ error: String(error) });
      }
    }

    // Let the dialog enter the layout before fitting or opening the session.
    const frame = requestAnimationFrame(() => { void connect(); });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(connectTimeout);
      window.removeEventListener('pagehide', onPageHide);
      observer.disconnect();
      closeSocket();
      disposeTouchInput?.();
      terminal.current = null;
      term.dispose();
    };
  }, [attempt, jobId, workspaceId, workdir, fontSize, screenReaderMode]);

  return { host, terminal, state, size, restart: () => setAttempt((value) => value + 1) };
}
