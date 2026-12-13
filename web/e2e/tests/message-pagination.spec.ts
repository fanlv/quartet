import { expect, test, type Page } from '../fixtures/test'
import {
  e2ePagedHistoryFirstAnswer,
  e2ePagedHistoryFirstQuestion,
  e2ePagedHistoryJobID,
  e2ePagedHistoryLastAnswer,
  e2ePagedHistoryRecordCount,
  e2ePagedHistorySessionID,
} from '../fixtures/e2e-environment'

// The chat page loads only the newest history page and pulls earlier ones in
// as the user scrolls up. On a terminal job every SSE reconnect re-reads that
// newest page and merges it back, which is where the conversation used to get
// corrupted: everything the page did not cover was dropped, and live-only
// bubbles were swept to the end of the list so an older bubble rendered below
// the newest message.

const historyURLFragment = `/sessions/${e2ePagedHistorySessionID}/messages`

/**
 * Serves the job event stream as a response that completes immediately, so the
 * SSE client keeps reconnecting on its own. Each successful reconnect runs the
 * production recovery path (onReconnect -> newest-page reload) without needing
 * a live aiProvider or a real network fault. Must be installed before navigation:
 * routes only apply to requests started after they are added.
 */
async function stubFlappingEventStream(page: Page) {
  await page.route('**/api/v1/job/*/events*', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      contentType: 'text/event-stream',
      body: ': keep-alive\n\n',
    })
  })
}

async function openPagedHistoryJob(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('quartet-language', 'en')
  })
  await page.goto(`/?workspaceId=ws-1&jobId=${e2ePagedHistoryJobID}`)
  await expect(page.getByTestId('auth-gate')).toHaveCount(0)
  await expect(page.getByTestId('job-chat')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible({ timeout: 30_000 })
}

/** Scrolls the transcript to the top until the opening question is rendered. */
async function pageBackToFirstQuestion(page: Page) {
  const list = page.getByTestId('message-list')
  const firstQuestion = page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })
  await expect.poll(async () => {
    await list.evaluate((el) => { el.scrollTop = 0 })
    await page.waitForTimeout(200)
    return await firstQuestion.count()
  }, { timeout: 40_000, message: 'backwards paging never reached the opening question' }).toBeGreaterThan(0)
}

function renderedMessageIDs(page: Page) {
  return page.locator('[data-testid="message-item"]').evaluateAll(
    (nodes) => nodes.map((node) => (node as HTMLElement).dataset.messageId ?? ''),
  )
}

/** Waits for the next reconnect-driven newest-page reload to land. */
async function waitForNewestPageReload(page: Page) {
  await page.waitForRequest(
    (request) => request.url().includes(historyURLFragment),
    { timeout: 60_000 },
  )
  // Let the merged list commit before asserting on the DOM.
  await page.waitForTimeout(1_500)
}

test('keeps paged-in history when a reconnect reloads the newest page', async ({ page }) => {
  test.setTimeout(180_000)
  await stubFlappingEventStream(page)
  await openPagedHistoryJob(page)

  // The opening question is far outside the newest page, so it only appears
  // after the upward scroll has pulled earlier pages in.
  await expect(page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })).toHaveCount(0)
  await pageBackToFirstQuestion(page)
  const renderedBefore = (await renderedMessageIDs(page)).length

  await waitForNewestPageReload(page)

  // Everything the user paged in must survive the reload, exactly once.
  await expect(page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })).toHaveCount(1)
  await expect(page.getByText(e2ePagedHistoryFirstAnswer, { exact: true })).toHaveCount(1)
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toHaveCount(1)
  expect((await renderedMessageIDs(page)).length).toBeGreaterThanOrEqual(renderedBefore)
})

test('newest-page reload keeps transcript order and renders no message twice', async ({ page }) => {
  test.setTimeout(180_000)
  await stubFlappingEventStream(page)
  await openPagedHistoryJob(page)
  await pageBackToFirstQuestion(page)
  const orderBefore = await renderedMessageIDs(page)

  await waitForNewestPageReload(page)
  const orderAfter = await renderedMessageIDs(page)

  // No id may render twice, and everything that was on screen before the
  // reload must still be in the same relative order — an older bubble
  // re-appearing below a newer one is exactly the reported symptom.
  expect(new Set(orderAfter).size).toBe(orderAfter.length)
  const survivors = orderBefore.filter((id) => orderAfter.includes(id))
  expect(survivors.length).toBeGreaterThan(0)
  expect(orderAfter.filter((id) => survivors.includes(id))).toEqual(survivors)
})

test('an empty newest page does not blank the transcript', async ({ page }) => {
  test.setTimeout(180_000)
  await stubFlappingEventStream(page)
  await openPagedHistoryJob(page)
  const renderedBefore = (await renderedMessageIDs(page)).length
  expect(renderedBefore).toBeGreaterThan(0)

  // A newest page that comes back empty (transcript not flushed yet) must
  // leave the rendered conversation alone rather than clearing it.
  await page.route(`**${historyURLFragment}*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ messages: [], page: { hasMoreBefore: false } }),
    })
  })

  await waitForNewestPageReload(page)

  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toHaveCount(1)
  expect((await renderedMessageIDs(page)).length).toBe(renderedBefore)
})

test('the chat page does not loop resolving an unresolvable AI Provider reference', async ({ page }) => {
  test.setTimeout(60_000)
  let resolveCalls = 0
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/ai-provider/display-info/resolve')) resolveCalls += 1
  })

  // The seeded session references an AI Provider that is not installed here, so the
  // page can never resolve it. Re-asking forever starved the browser's
  // per-origin connection pool and kept the page re-rendering.
  await openPagedHistoryJob(page)
  await page.waitForTimeout(5_000)
  const afterIdle = resolveCalls
  await page.waitForTimeout(5_000)

  expect(resolveCalls).toBeLessThanOrEqual(afterIdle + 1)
  expect(resolveCalls).toBeLessThan(10)
})

// The message queue reports the message the backend is currently running as
// `active`, and the run persists it before the AI Provider produces anything. On a
// turn long enough to push it out of the newest page it is therefore on disk
// but ABOVE the loaded window, and treating "not in the rendered list" as "not
// sent yet" appended the user's own question below the replies to it.
const runningQueueActiveID = `${e2ePagedHistorySessionID}-seed-0`

async function stubQueueRunningTheOpeningQuestion(page: Page) {
  await page.route('**/api/v1/job/*/message-queue*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        code: 0,
        queue: {
          jobId: e2ePagedHistoryJobID,
          version: 1,
          paused: false,
          willContinue: true,
          items: [],
          active: {
            id: runningQueueActiveID,
            state: 'processing',
            // Fixed epoch timestamp: unambiguously older than every record the
            // newest page carries, whatever wall clock the fixture seeded with.
            createdAt: 1,
            messages: [{ content: e2ePagedHistoryFirstQuestion }],
          },
        },
      }),
    })
  })
}

test('the running message stays above the loaded window instead of below its replies', async ({ page }) => {
  test.setTimeout(180_000)
  await stubQueueRunningTheOpeningQuestion(page)
  await stubFlappingEventStream(page)
  await openPagedHistoryJob(page)

  // Pinned to the front of the window, not appended after the newest reply.
  await expect.poll(async () => (await renderedMessageIDs(page))[0], {
    timeout: 30_000,
    message: 'the running message never rendered above the loaded window',
  }).toBe(runningQueueActiveID)
  const idsOnLoad = await renderedMessageIDs(page)
  expect(idsOnLoad[idsOnLoad.length - 1]).not.toBe(runningQueueActiveID)
  await expect(page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })).toHaveCount(1)

  // A newest-page reload must not move it back to the end of the list.
  await waitForNewestPageReload(page)
  expect((await renderedMessageIDs(page))[0]).toBe(runningQueueActiveID)

  // Paging back brings in the real record. Poll on the opening ANSWER, not the
  // question: the pinned stand-in already renders the question's text, so
  // waiting on that would pass without any paging happening at all.
  const list = page.getByTestId('message-list')
  const firstAnswer = page.getByText(e2ePagedHistoryFirstAnswer, { exact: true })
  await expect.poll(async () => {
    await list.evaluate((el) => { el.scrollTop = 0 })
    await page.waitForTimeout(200)
    return await firstAnswer.count()
  }, { timeout: 60_000, message: 'backwards paging never reached the opening exchange' }).toBeGreaterThan(0)

  // The real record supersedes the stand-in: still exactly one opening
  // question, still at the top, and nothing is pinned any more.
  await expect(page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })).toHaveCount(1)
  await expect(page.locator('[data-round-head-pinned="true"]')).toHaveCount(0)
  const idsAfterPaging = await renderedMessageIDs(page)
  expect(idsAfterPaging[0]).toBe(runningQueueActiveID)
  expect(new Set(idsAfterPaging).size).toBe(idsAfterPaging.length)
})

test('keeps the newest page on open and retains revealed history after returning to the bottom', async ({ page }) => {
  test.setTimeout(180_000)
  await openPagedHistoryJob(page)

  // The newest page already fills the viewport. Prefetching the previous page
  // must not insert its messages before the reader scrolls up.
  expect(await renderedMessageIDs(page)).toHaveLength(80)

  const list = page.getByTestId('message-list')
  const firstQuestion = page.getByText(e2ePagedHistoryFirstQuestion, { exact: true })
  await expect.poll(async () => {
    await list.evaluate((el) => { el.scrollTop = 0 })
    await page.waitForTimeout(200)
    return await firstQuestion.count()
  }, { timeout: 40_000, message: 'backwards paging never reached the opening question' }).toBeGreaterThan(0)

  // The whole transcript is loaded now: nothing may be hidden above the top,
  // which is what silently dropped the opening exchange out of the render.
  const ids = await renderedMessageIDs(page)
  expect(ids[0]).toBe(`${e2ePagedHistorySessionID}-seed-0`)
  expect(ids).toHaveLength(e2ePagedHistoryRecordCount)
  await expect(page.getByTestId('message-history-loader')).toHaveCount(0)

  const backToBottom = page.getByTestId('timeline-back-to-bottom')
  await backToBottom.click()
  await expect(backToBottom).toHaveCount(0)
  await expect.poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
  expect(await renderedMessageIDs(page)).toEqual(ids)
  await expect(page.getByTestId('message-history-loader')).toHaveCount(0)
})

const foldedThoughts = Array.from({ length: 79 }, (_, index) => ({
  id: `thought-${index}`,
  role: 'assistant',
  content: 'A step in the process',
  isThinking: true,
}))

test('automatically fills a short collapsed transcript and hides the history control', async ({ page }) => {
  await page.route(`**${historyURLFragment}*`, async (route) => {
    const before = new URL(route.request().url()).searchParams.get('before')
    const messages = before === 'opening'
      ? [{ id: 'question', role: 'user', content: 'Opening question in the compact transcript' }]
      : before === 'process'
        ? foldedThoughts
        : [{ id: 'latest', role: 'assistant', content: e2ePagedHistoryLastAnswer }]
    const nextCursor = before === 'opening' ? undefined : before === 'process' ? 'opening' : 'process'
    await route.fulfill({ json: { messages, page: { hasMoreBefore: !!nextCursor, beforeCursor: nextCursor } } })
  })

  await openPagedHistoryJob(page)
  await expect(page.getByText('Opening question in the compact transcript')).toBeVisible()
  await expect(page.getByTestId('reply-process-header')).toHaveCount(1)
  await expect(page.getByTestId('message-history-loader')).toHaveCount(0)
  expect(await page.getByTestId('message-list').evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
})

test('loads several turns in one action when a raw page contains only one visible reply', async ({ page }) => {
  await page.route(`**${historyURLFragment}*`, async (route) => {
    const before = new URL(route.request().url()).searchParams.get('before')
    if (!before) {
      await route.continue()
      return
    }
    if (before === 'older-turns') {
      const messages = Array.from({ length: 4 }, (_, index) => [
        { id: `old-question-${index}`, role: 'user', content: `Earlier question ${index + 1}` },
        { id: `old-answer-${index}`, role: 'assistant', content: `Earlier answer ${index + 1}` },
      ]).flat()
      await route.fulfill({ json: { messages, page: { hasMoreBefore: false } } })
      return
    }
    const messages = [...foldedThoughts, { id: 'reply', role: 'assistant', content: 'Previous reply' }]
    await route.fulfill({ json: { messages, page: { hasMoreBefore: true, beforeCursor: 'older-turns' } } })
  })

  await openPagedHistoryJob(page)
  const latestAnswer = page.getByText(e2ePagedHistoryLastAnswer, { exact: true })
  const before = await latestAnswer.evaluate((el) => el.getBoundingClientRect().top)
  await page.getByRole('button', { name: 'View earlier messages' }).evaluate((button: HTMLButtonElement) => button.click())

  await expect(page.getByText('Earlier question 1', { exact: true })).toHaveCount(1)
  await expect(page.getByText('Earlier answer 4', { exact: true })).toHaveCount(1)
  await expect(page.getByText('Previous reply', { exact: true })).toHaveCount(1)
  await expect(page.getByTestId('message-history-loader')).toHaveCount(0)
  const after = await latestAnswer.evaluate((el) => el.getBoundingClientRect().top)
  expect(Math.abs(after - before)).toBeLessThan(3)
})
