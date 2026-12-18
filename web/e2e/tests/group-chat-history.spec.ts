import { expect, test, type Page } from '../fixtures/test'

const isGroupChat = (url: URL) => url.pathname === '/api/v1/job/group-chat'

function messages(first: number, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const number = first + index
    return {
      id: `message-${number}`, jobId: `job-${number}`, sessionId: `session-${number}`,
      agentId: 'agent-1', agent: { id: 'agent-1', name: 'Main Agent' },
      title: 'Timeline test', workdir: '', role: 'user', timestamp: 1_700_000_000_000 + number * 1000,
      content: `Group timeline message ${number}`,
    }
  })
}

async function openGroupChat(page: Page) {
  await page.addInitScript(() => localStorage.setItem('quartet-language', 'en'))
  await page.goto('/')
  const list = page.getByTestId('group-chat-home').locator('.group-chat-timeline')
  await expect(list).toBeVisible({ timeout: 20_000 })
  return list
}

const distanceFromBottom = (node: HTMLElement) => node.scrollHeight - node.clientHeight - node.scrollTop

for (const outsideHead of [false, true]) {
  test(`stopping a reply while browsing the home timeline (${outsideHead ? 'located reply' : 'recent reply'})`, async ({ page }) => {
    const [question, ...recent] = messages(1, 40)
    const session = { ...question, mode: 'interactive', title: 'Active session', startedAt: question.timestamp }
    const reply = {
      ...session, id: 'running-reply', role: 'assistant', state: 'streaming', replying: true,
      content: 'Partial answer',
      activity: [{
        id: 'tool-1', kind: 'tool', content: '', startedAt: session.startedAt,
        toolCallName: 'read_file', toolCallStatus: 'Processing',
      }],
    }
    let stopped = false
    await page.route(`**/api/v1/job/${session.jobId}/stop`, route => {
      stopped = true
      return route.fulfill({ json: { code: 0, status: 'stopped' } })
    })
    await page.route(isGroupChat, route => {
      const query = new URL(route.request().url()).searchParams
      if (query.get('runningJobId') === session.jobId) {
        return route.fulfill({ json: { messages: [reply], nextCursor: '', revision: '' } })
      }
      const revision = stopped ? 'stopped' : 'running'
      const currentReply = stopped ? {
        ...reply, state: undefined, replying: undefined, finishedAt: session.startedAt + 1200,
        activity: [{ ...reply.activity[0], toolCallStatus: 'Placeholder' }],
      } : reply
      return route.fulfill({ json: query.get('revision') === revision
        ? { unchanged: true, messages: [], nextCursor: '', revision }
        : {
          messages: outsideHead ? recent : [{ ...question, state: stopped ? undefined : 'processing' }, currentReply, ...recent],
          runningSessions: stopped ? undefined : [session],
          nextCursor: '', revision,
        } })
    })

    const list = await openGroupChat(page)
    const running = page.getByTestId('running-chat-sessions')
    await running.getByRole('button', { name: session.title }).click()
    const card = list.getByRole('article').filter({ hasText: reply.content })
    const process = card.getByTestId('reply-process-header')
    const stop = card.getByRole('button', { name: 'Stop', exact: true })
    await expect(card).toBeInViewport()
    await expect(process).toHaveAttribute('data-active', 'true')
    await process.click()
    await expect(card.locator('[data-tool-status="processing"]')).toHaveCount(1)

    await stop.click()
    await expect(running).toHaveCount(0)
    await expect(process).toHaveAttribute('data-active', 'false')
    await expect(process).toContainText('Execution ended')
    await expect(card.locator('[data-tool-status="processing"]')).toHaveCount(0)
    await expect(card.locator('.duration-badge--running')).toHaveCount(0)
    await expect(stop).toHaveCount(0)
    await expect(card).toBeInViewport()
    await expect(page.getByTestId('timeline-back-to-bottom')).toBeVisible()
    if (!outsideHead) await expect(list.getByText('Working', { exact: true })).toHaveCount(0)
  })
}

test('scrolling to the top pages once and keeps the visible row across a head refresh', async ({ page }) => {
  const recent = messages(21, 20)
  const earlier = messages(1, 20)
  const pendingPage = Promise.withResolvers<void>()
  let headUpdated = false
  const requestedCursors: string[] = []
  await page.route(isGroupChat, async route => {
    const query = new URL(route.request().url()).searchParams
    const cursor = query.get('before')
    if (cursor) {
      requestedCursors.push(cursor)
      await pendingPage.promise
      await route.fulfill({ json: { messages: [...earlier, recent[0]], revision: 'earlier', nextCursor: '' } })
      return
    }
    const revision = headUpdated ? 'updated' : 'recent'
    const nextCursor = headUpdated ? 'new-boundary' : 'old-boundary'
    const pageMessages = headUpdated ? [...recent.slice(1), ...messages(41, 1)] : recent
    await route.fulfill({ json: query.get('revision') === revision
      ? { unchanged: true, messages: [], revision, nextCursor }
      : { messages: pageMessages, revision, nextCursor } })
  })

  const list = await openGroupChat(page)
  const bottom = page.getByTestId('timeline-back-to-bottom')
  const firstRecent = list.getByText('Group timeline message 21', { exact: true })
  const firstEarlier = list.getByText('Group timeline message 1', { exact: true })
  await expect(list.getByText('Group timeline message 40', { exact: true })).toBeInViewport()
  await expect(bottom).toHaveCount(0)

  await list.hover()
  await page.mouse.wheel(0, -220)
  await expect(bottom).toHaveAccessibleName('Back to bottom')
  expect(requestedCursors).toEqual([])
  await list.evaluate(node => { node.scrollTop = 0 })
  await expect(page.getByTestId('group-chat-loading-earlier')).toBeVisible()
  await expect.poll(() => requestedCursors).toEqual(['old-boundary'])

  headUpdated = true
  await expect(bottom).toHaveAccessibleName('New messages')
  await expect(firstRecent).toBeInViewport()
  await list.evaluate(node => { node.scrollTop = 110 })
  const anchorY = await firstRecent.evaluate(node => node.getBoundingClientRect().top)
  pendingPage.resolve()
  await expect(firstEarlier).toHaveCount(1)
  await expect(firstRecent).toHaveCount(1)
  const restoredY = await firstRecent.evaluate(node => node.getBoundingClientRect().top)
  expect(Math.abs(restoredY - anchorY)).toBeLessThanOrEqual(1)
  expect(requestedCursors).toEqual(['old-boundary'])

  await bottom.click()
  await expect(list.getByText('Group timeline message 41', { exact: true })).toBeInViewport()
  await expect(firstRecent).toHaveCount(1)
  await expect(firstEarlier).toHaveCount(1)
  await expect(bottom).toHaveCount(0)
  await expect.poll(() => list.evaluate(distanceFromBottom)).toBeLessThanOrEqual(1)
})

test('a late history page cannot move the viewport after returning to the bottom', async ({ page }) => {
  const pendingPage = Promise.withResolvers<void>()
  const requestedPage = Promise.withResolvers<void>()
  const handledPage = Promise.withResolvers<void>()
  await page.route(isGroupChat, async route => {
    if (new URL(route.request().url()).searchParams.has('before')) {
      requestedPage.resolve()
      await pendingPage.promise
      await route.fulfill({ json: { messages: messages(1, 1), revision: 'older', nextCursor: '' } })
      handledPage.resolve()
    } else {
      await route.fulfill({ json: { messages: messages(21, 20), revision: 'recent', nextCursor: 'earlier' } })
    }
  })
  const list = await openGroupChat(page)
  await expect(list.getByText('Group timeline message 40', { exact: true })).toBeInViewport()
  await list.evaluate(node => { node.scrollTop = 0 })
  await expect(page.getByTestId('group-chat-loading-earlier')).toBeVisible()
  await requestedPage.promise
  await page.getByTestId('timeline-back-to-bottom').click()
  pendingPage.resolve()
  await handledPage.promise
  await expect(list.getByText('Group timeline message 40', { exact: true })).toBeInViewport()
  await expect(list.getByText('Group timeline message 1', { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('timeline-back-to-bottom')).toHaveCount(0)
  await expect.poll(() => list.evaluate(distanceFromBottom)).toBeLessThanOrEqual(1)
})

test('a short timeline fills automatically and offers retry after a failed page', async ({ page }) => {
  let attempts = 0
  let latestPolls = 0
  await page.route(isGroupChat, async route => {
    if (new URL(route.request().url()).searchParams.has('before')) {
      attempts++
      if (attempts === 1) {
        await route.fulfill({ status: 500, body: 'Earlier page fixture error' })
      } else {
        await route.fulfill({ json: { messages: messages(1, 24), revision: 'older', nextCursor: '' } })
      }
      return
    }
    latestPolls++
    await route.fulfill({ json: { messages: messages(25, 1), revision: 'recent', nextCursor: 'earlier' } })
  })
  const list = await openGroupChat(page)
  const retry = page.getByRole('button', { name: 'Load earlier messages' })
  await expect(retry).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('Earlier page fixture error')
  await expect.poll(() => latestPolls).toBeGreaterThan(1)
  expect(attempts).toBe(1)

  await retry.click()
  await expect(list.getByText('Group timeline message 1', { exact: true })).toHaveCount(1)
  await expect(list.getByText('Group timeline message 25', { exact: true })).toBeInViewport()
  await expect(retry).toHaveCount(0)
  expect(attempts).toBe(2)
})

test('a large initial page renders a bounded window and reveals cached rows first', async ({ page }) => {
  const recent = messages(1, 1000).map((row, index) => ({ ...row, jobId: `job-${index % 20}` }))
  let requestsForEarlier = 0
  await page.route(isGroupChat, route => {
    if (new URL(route.request().url()).searchParams.has('before')) requestsForEarlier++
    return route.fulfill({ json: { messages: recent, revision: 'recent', nextCursor: 'earlier' } })
  })
  const list = await openGroupChat(page)
  await expect(list.getByText('Group timeline message 1000', { exact: true })).toBeInViewport()
  await expect(list.locator('.group-chat-message')).toHaveCount(80)
  await list.evaluate(node => { node.scrollTop = 0 })
  await expect(list.locator('.group-chat-message')).toHaveCount(160)
  await expect(list.getByText('Group timeline message 921', { exact: true })).toBeInViewport()
  expect(requestsForEarlier).toBe(0)
})
