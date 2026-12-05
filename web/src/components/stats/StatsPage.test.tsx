import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StatsPage } from './StatsPage';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('StatsPage token trend accessibility', () => {
  it('shows the latest day by default, ignores hover, and uses arrow keys to select adjacent days', async () => {
    const totals = (total: number, imageEstimate: number) => ({
      totalMs: 1_000,
      turnCount: 1,
      assistantCount: 1,
      thoughtCount: 0,
      toolCallCount: 0,
      tokens: {
        total,
        reported: total,
        input: total,
        output: 0,
        cachedRead: 0,
        cachedWrite: 0,
        reasoning: 0,
        imageEstimate,
        estimated: 0,
        reportedTurns: 1,
        estimatedTurns: 0,
        assistant: 0,
        thought: 0,
        toolCall: 0,
      },
    });
    const daily = [
      { date: '2026-08-24', totals: totals(100, 10) },
      { date: '2026-08-25', totals: totals(200, 20) },
      { date: '2026-08-26', totals: totals(300, 30) },
    ];
    const report = {
      range: { from: '2026-08-24', to: '2026-08-26' },
      byWorkspace: [{ workspaceId: 'example', workspaceName: 'Example', ...totals(600, 60) }],
      byModel: [],
      byTool: [],
      dashboard: { hourly: false, totals: { tokens: 0 }, aiProviders: {}, models: [], periods: [] },
      activity: {
        hourly: false, totals: totals(600, 60), detailedTurns: 3, aiProviderTokens: {},
        periods: daily.map((period) => ({ ...period, startAt: Date.parse(period.date), detailedTurns: 1 })),
      },
      note: 'stats.tokensLocalEstimateNote',
    };
    vi.mocked(fetch).mockImplementation(async (input) => jsonResponse(
      String(input).startsWith('/api/v1/stats/system')
        ? { hostname: 'test-machine', sampledAt: '2026-08-26T12:00:00Z', cpu: null, memory: null, disk: null, errors: [] }
        : report,
    ));

    render(<StatsPage />);
    fireEvent.click(screen.getByRole('button', { name: /^Token$/ }));

    const chart = await screen.findByRole('group', { name: /Usage trend by day/ });
    const days = within(chart).getAllByRole('button');
    expect(days).toHaveLength(3);
    expect(days.map((day) => day.getAttribute('tabindex'))).toEqual(['-1', '-1', '0']);
    expect(days.map((day) => day.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
    expect(days[2]).toHaveAccessibleName('Aug 26, 2026, Total Token: 300');

    fireEvent.mouseEnter(days[0]);
    expect(days[2]).toHaveAttribute('aria-pressed', 'true');

    act(() => {
      days[0].focus();
    });
    expect(days[0]).toHaveAttribute('aria-pressed', 'true');
    expect(days[0]).toHaveAccessibleName('Aug 24, 2026, Total Token: 100');
    fireEvent.keyDown(days[0], { key: 'ArrowRight' });

    expect(document.activeElement).toBe(days[1]);
    expect(days.map((day) => day.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
    expect(days.map((day) => day.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    expect(days[1]).toHaveAccessibleName('Aug 25, 2026, Total Token: 200');
    expect(screen.queryByRole('region', { name: /Token breakdown for/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('Image estimate')).toHaveLength(1);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
