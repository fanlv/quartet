import { expect, test } from '../fixtures/test'

type Totals = {
  totalMs: number
  turnCount: number
  assistantCount: number
  thoughtCount: number
  toolCallCount: number
  tokens: {
    total: number
    reported: number
    input: number
    output: number
    cachedRead: number
    cachedWrite: number
    reasoning: number
    imageEstimate: number
    estimated: number
    reportedTurns: number
    estimatedTurns: number
    assistant: number
    thought: number
    toolCall: number
  }
}

function dateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function shiftedDateKey(days: number) {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return dateKey(date)
}

function totals(totalMs: number, tokens: number, turnCount = 2, toolCallCount = 1): Totals {
  return {
    totalMs,
    turnCount,
    assistantCount: turnCount,
    thoughtCount: 0,
    toolCallCount,
    tokens: {
      total: tokens,
      reported: tokens,
      input: Math.round(tokens * 0.8),
      output: Math.round(tokens * 0.2),
      cachedRead: 0,
      cachedWrite: 0,
      reasoning: 0,
      imageEstimate: 0,
      estimated: 0,
      reportedTurns: turnCount,
      estimatedTurns: 0,
      assistant: 0,
      thought: 0,
      toolCall: 0,
    },
  }
}

test('selecting a usage-statistics date does not draw a focus frame', async ({ page }, testInfo) => {
  const dates = [shiftedDateKey(-2), shiftedDateKey(-1), shiftedDateKey(0)]
  const daily = [totals(3_600_000, 1_000), totals(7_200_000, 2_000), totals(10_800_000, 3_000)]

  await page.route('**/api/v1/stats/usage**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      range: { from: dates[0], to: dates[2] },
      byAgent: [{ agentId: 'agent-1', agentName: 'E2E Agent', ...totals(21_600_000, 6_000) }],
      byModel: [],
      byTool: [],
      dashboard: { hourly: false, totals: { tokens: 0 }, aiProviders: {}, models: [], periods: [] },
      activity: {
        hourly: false, totals: totals(21_600_000, 6_000), detailedTurns: 6, aiProviderTokens: {},
        periods: dates.map((date, index) => ({ date, startAt: Date.parse(date), totals: daily[index], detailedTurns: 2 })),
      },
      note: '',
    }),
  }))
  await page.goto('/?agentId=agent-1&view=stats')

  const stats = page.locator('main.stats-page')
  await expect(stats).toBeVisible()
  await expect(stats.getByRole('group', { name: 'View', exact: true }).getByRole('button')).toHaveText([
    'Cost', 'Token', 'Duration', 'Turn', 'Tool Calls', 'Cache', 'Agents',
  ])
  await stats.getByRole('button', { name: 'Token', exact: true }).click()
  const days = stats.getByRole('group', { name: /Usage trend by day/ }).getByRole('button')
  await expect(days).toHaveCount(3)

  const selectedDay = days.first()
  await selectedDay.click()
  await expect(selectedDay).toHaveAttribute('aria-pressed', 'true')
  await expect(stats.locator('.usage-period-detail')).toHaveCount(0)
  await expect(stats.getByRole('heading', { name: 'Token accounting method (by Turn)' })).toHaveCount(1)

  const focusStyle = await selectedDay.evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      outlineStyle: style.outlineStyle,
      stroke: style.stroke,
      filter: style.filter,
    }
  })
  expect(focusStyle).toMatchObject({
    outlineStyle: 'none',
    stroke: 'none',
    filter: 'none',
  })

  await page.screenshot({ path: testInfo.outputPath('stats-date-selected.png'), fullPage: true })
})

test('daily charts show each model, agent, and top tool', async ({ page }, testInfo) => {
  const dates = [shiftedDateKey(-1), shiftedDateKey(0)]
  const studio = { agentId: 'agent-1', agentName: 'Studio' }
  const lab = { agentId: 'agent-lab', agentName: 'Lab' }
  const alpha = totals(120_000, 1_000, 3, 5)
  const beta = totals(240_000, 2_000, 5, 6)
  alpha.tokens.cachedRead = 200
  beta.tokens.cachedRead = 960
  const firstDayTotals = totals(360_000, 3_000, 8, 11)
  firstDayTotals.tokens.cachedRead = alpha.tokens.cachedRead + beta.tokens.cachedRead
  const nextDayAlpha = totals(180_000, 1_500, 4, 55)
  // The report orders tools by time spent. The trend ranks them by calls.
  const byTool = Array.from({ length: 11 }, (_, i) => ({ toolKey: `tool-${i + 1}`, count: i + 1, totalMs: (11 - i) * 1_000 }))
  const periods = [
    {
      date: dates[0], startAt: Date.parse(dates[0]), totals: firstDayTotals, detailedTurns: 8,
      models: { alpha, beta }, agents: [{ ...studio, agentId: 'agent-old-studio', ...alpha }, { ...lab, ...beta }],
      tools: byTool.map((tool) => ({ ...tool, count: 1, totalMs: tool.count === 1 ? tool.totalMs : 500 })),
    },
    {
      date: dates[1], startAt: Date.parse(dates[1]), totals: nextDayAlpha, detailedTurns: 4,
      models: { alpha: nextDayAlpha }, agents: [{ ...studio, ...nextDayAlpha }],
      tools: byTool.filter((tool) => tool.count > 1).map((tool) => ({ ...tool, count: tool.count - 1, totalMs: tool.totalMs - 500 })),
    },
  ]
  const alphaTotal = totals(300_000, 2_500, 7, 60)
  alphaTotal.tokens.cachedRead = alpha.tokens.cachedRead
  const rangeTotals = totals(540_000, 4_500, 12, 66)
  rangeTotals.tokens.cachedRead = firstDayTotals.tokens.cachedRead
  await page.route('**/api/v1/stats/usage**', route => route.fulfill({ json: {
    byAgent: [{ ...studio, ...alphaTotal }, { ...lab, ...beta }],
    byModel: [{ modelId: 'alpha', modelName: 'Model A', ...alphaTotal }, { modelId: 'beta', modelName: 'Model B', ...beta }],
    byTool,
    dashboard: { hourly: false, totals: { tokens: 0 }, aiProviders: {}, models: [], periods: [] },
    activity: { hourly: false, totals: rangeTotals, detailedTurns: 12, aiProviderTokens: {}, periods },
  } }))
  await page.goto('/?agentId=agent-1&view=stats')

  const stats = page.locator('main.stats-page')
  const tabs = stats.getByRole('group', { name: 'View', exact: true })
  const chart = stats.locator('section.usage-chart')
  const legend = chart.locator('.stats-trend-legend')
  const days = chart.getByRole('group', { name: /Usage trend by day/ }).getByRole('button')

  await tabs.getByRole('button', { name: 'Duration', exact: true }).click()
  await expect(legend.getByRole('button')).toHaveText(['Model A', 'Model B'])
  await days.first().click()
  await expect(legend.locator('b')).toHaveText(['2m', '4m'])
  const betaLine = legend.getByRole('button', { name: /Model B/ })
  await betaLine.click()
  await expect(betaLine).toHaveAttribute('aria-pressed', 'false')
  await expect(chart.locator('svg path[stroke-width="2"]')).toHaveCount(1)

  await tabs.getByRole('button', { name: 'Turn', exact: true }).click()
  await expect(legend.getByRole('button')).toHaveText(['Lab', 'Studio'])
  await days.first().click()
  await expect(legend.locator('b')).toHaveText(['5', '3'])
  await days.last().click()
  await expect(legend.locator('b')).toHaveText(['0', '4'])

  await tabs.getByRole('button', { name: 'Tool Calls', exact: true }).click()
  await expect(legend.getByRole('button')).toHaveText(Array.from({ length: 10 }, (_, i) => `tool-${11 - i}`))
  await days.last().click()
  await expect(legend.locator('b')).toHaveText(Array.from({ length: 10 }, (_, i) => String(10 - i)))
  await page.screenshot({ path: testInfo.outputPath('daily-tool-trends.png'), fullPage: true })

  await tabs.getByRole('button', { name: 'Cache', exact: true }).click()
  await expect(legend.getByRole('button')).toHaveText(['Model A', 'Model B'])
  await days.first().click()
  await expect(legend.locator('b')).toHaveText(['25%', '60%'])
  await days.last().click()
  await expect(legend.locator('b')).toHaveText(['0%', '—'])
})

test('agent trends and the single breakdown follow the chosen metric and period', async ({ page }, testInfo) => {
  const dates = [shiftedDateKey(-1), shiftedDateKey(0)]
  const studio = { agentId: 'agent-1', agentName: 'Studio' }
  const lab = { agentId: 'agent-lab', agentName: 'Lab' }
  const periods = [
    {
      date: dates[0], startAt: Date.parse(dates[0]), totals: totals(0, 600, 1, 0), partial: true, detailedTurns: 0,
      agents: [{ ...studio, agentId: 'agent-old-studio', ...totals(0, 600, 1, 0) }],
    },
    {
      date: dates[1], startAt: Date.parse(dates[1]), totals: totals(3000, 2300, 5, 18), detailedTurns: 5,
      agents: [{ ...studio, ...totals(2000, 800, 3, 12) }, { ...lab, ...totals(1000, 1500, 2, 6) }],
    },
  ]
  await page.route('**/api/v1/stats/usage**', route => route.fulfill({
    json: {
      byAgent: [{ ...studio, ...totals(2000, 1400, 4, 12) }, { ...lab, ...totals(1000, 1500, 2, 6) }],
      byModel: [], byTool: [],
      aiProviderIds: ['codex'],
      dashboard: { hourly: false, totals: { tokens: 0 }, aiProviders: {}, models: [], periods: [] },
      activity: {
        hourly: new URL(route.request().url()).searchParams.get('hours') === '24',
        totals: totals(3000, 2900, 6, 18), partial: true, detailedTurns: 5, aiProviderTokens: {}, periods,
      },
    },
  }))
  await page.goto('/?agentId=agent-1&view=stats')

  const stats = page.locator('main.stats-page')
  await stats.getByRole('button', { name: 'Agents', exact: true }).click()
  await expect(stats.getByRole('heading', { name: 'Daily usage by agent' })).toBeVisible()
  const metrics = stats.getByRole('group', { name: 'Trend metric' })
  const chartDays = stats.getByRole('group', { name: /Usage trend by day/ }).getByRole('button')
  const table = stats.getByRole('table')
  const firstAgent = table.locator('tbody tr').first().getByRole('rowheader')
  const scope = stats.locator('.usage-detail-scope')

  await expect(metrics.getByRole('button', { name: 'Turn' })).toHaveAttribute('aria-pressed', 'true')
  await expect(stats.getByRole('button', { name: 'Studio', exact: true }).filter({ has: page.locator('.usage-dot') })).toHaveCount(1)
  await expect(table).toHaveCount(1)
  await expect(scope).toHaveText('Entire range')
  await expect(chartDays.last()).toHaveAttribute('aria-pressed', 'false')
  await expect(firstAgent).toHaveText('Studio')
  await expect(table.getByRole('row', { name: /^Total/ }).getByRole('cell')).toHaveText(['6', '2.9K', '18', '3s'])
  await expect(stats.getByRole('heading', { name: 'Agent totals' })).toBeVisible()
  await expect(stats.getByRole('group', { name: 'Details', exact: true })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('agent-usage.png'), fullPage: true })

  await metrics.getByRole('button', { name: 'Total Token' }).click()
  await expect(chartDays.last()).toHaveAccessibleName(/Total Token: 2\.3K/i)
  await expect(table.getByRole('columnheader', { name: 'Total Token' })).toHaveAttribute('aria-sort', 'descending')
  await expect(firstAgent).toHaveText('Lab')
  await chartDays.last().click()
  await expect(scope).toContainText('Entire range')
  await expect(table.getByRole('row', { name: /^Studio/ }).getByRole('cell')).toHaveText(['1.4K', '4', '12', '2s'])
  await scope.getByRole('button', { name: 'Only this day' }).click()
  await expect(table.getByRole('row', { name: /^Studio/ }).getByRole('cell')).toHaveText(['800', '3', '12', '2s'])
  await expect(table.getByRole('row', { name: /^Total/ }).getByRole('cell')).toHaveText(['2.3K', '5', '18', '3s'])

  await metrics.getByRole('button', { name: 'Tool Calls' }).click()
  await expect(chartDays.last()).toHaveAccessibleName(/Tool Calls: 18/i)
  await expect(firstAgent).toHaveText('Studio')
  await chartDays.first().click()
  await expect(table.getByRole('row', { name: /^Studio/ }).getByRole('cell')).toHaveText(['—', '1', '600', '—'])
  await expect(table.getByRole('row', { name: /^Lab/ })).toHaveCount(0)
  await expect(table.getByRole('row', { name: /^Total/ }).getByRole('cell')).toHaveText(['—', '1', '600', '—'])
  await scope.getByRole('button', { name: 'Back to entire range' }).click()
  await expect(table.getByRole('row', { name: /^Lab/ })).toBeVisible()

  await stats.getByRole('button', { name: 'Past 24 hours' }).click()
  await expect(stats.getByRole('heading', { name: 'Hourly usage by agent' })).toBeVisible()
  await expect(metrics.getByRole('button', { name: 'Tool Calls' })).toHaveAttribute('aria-pressed', 'true')

  await page.setViewportSize({ width: 390, height: 844 })
  const range = stats.getByRole('combobox', { name: 'Range' })
  const mode = stats.getByRole('combobox', { name: 'View', exact: true })
  await expect(mode).toBeInViewport({ ratio: 1 })
  await expect(range).toBeInViewport({ ratio: 1 })
  await expect(stats.getByRole('combobox', { name: 'Agents', exact: true })).toBeInViewport({ ratio: 1 })
  await expect(stats.getByRole('combobox', { name: 'AI Provider', exact: true })).toBeInViewport({ ratio: 1 })
  await expect(range).toHaveValue('24h')
  await metrics.getByRole('button', { name: 'Turn' }).click()
  const hours = stats.getByRole('group', { name: /Usage trend by hour/ }).getByRole('button')
  await expect(hours.last()).toHaveAccessibleName(/Turn: 5/i)
  await hours.last().click()
  await scope.getByRole('button', { name: 'Only this hour' }).click()
  await expect(table.getByRole('row', { name: /^Studio/ }).getByRole('cell')).toHaveText(['3', '800', '12', '2s'])
  await range.selectOption('7d')
  await expect(stats.getByRole('heading', { name: 'Daily usage by agent' })).toBeVisible()
  await expect(scope).toHaveText('Entire range')

  await mode.selectOption('cost')
  await expect(range).toHaveValue('7d')
  await range.selectOption('custom')
  await expect(stats.getByLabel('Start date')).toBeInViewport({ ratio: 1 })
  await expect(stats.getByLabel('End date')).toBeInViewport({ ratio: 1 })
})
