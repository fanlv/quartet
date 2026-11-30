import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionStatusProvider } from '../contexts/ConnectionStatus';
import { copyToClipboard } from '../utils/clipboard';
import { ConnectionIndicator } from './ConnectionIndicator';

vi.mock('../utils/clipboard', () => ({ copyToClipboard: vi.fn(async () => {}) }));

function renderIndicator() {
  const { container } = render(
    <ConnectionStatusProvider><ConnectionIndicator /></ConnectionStatusProvider>,
  );
  const dialog = container.querySelector('dialog')!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  return { button: screen.getByRole('button', { name: 'Connection status' }), dialog };
}

describe('ConnectionIndicator', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps probing after repeated failures and returns to connected automatically', async () => {
    const health = vi.mocked(fetch)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response('Starting server', { status: 503 }))
      .mockResolvedValueOnce(new Response('{"buildTime":"2026-01-01T00:00:00Z"}'));
    const { button, dialog } = renderIndicator();

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(button).toHaveAccessibleDescription('Reconnecting');
    fireEvent.click(button);
    expect(dialog).toHaveAttribute('open');

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(button).toHaveAccessibleDescription('Reconnecting');
    expect(within(dialog).getByText(/Starting server/)).toBeVisible();

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(health).toHaveBeenCalledTimes(3);
    expect(button).toHaveAccessibleDescription('Connected');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Connected');
  });

  it('opens a dialog with the full error and copy and close actions', async () => {
    const body = '{"message":"Proxy unavailable","detail":"Fixture diagnostic"}';
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, {
      status: 502, statusText: 'Bad Gateway',
    }));
    const { button, dialog } = renderIndicator();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(button);

    const actions = within(dialog).getAllByRole('button');
    expect(actions.map(action => action.textContent)).toEqual(['Copy full error', 'Close']);
    const detail = `GET ${window.location.origin}/api/v1/health\nHTTP 502 Bad Gateway\n\n${body}`;
    expect(dialog.querySelector('pre')?.textContent).toBe(detail);
    await act(async () => { fireEvent.click(actions[0]); });
    expect(copyToClipboard).toHaveBeenCalledWith(detail, dialog);
    fireEvent.click(actions[1]);
    expect(dialog).not.toHaveAttribute('open');
  });
});
