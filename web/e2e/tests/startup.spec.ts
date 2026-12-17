import fs from 'node:fs/promises'
import path from 'node:path'
import type { Route } from '@playwright/test'

import { expect, showNewConversation, test, type APIRequestContext, type Page } from '../fixtures/test'
import {
  e2eAIProviderType,
  e2eAuthHeaders,
  e2eInterruptedRunningJobID,
  e2eLegacyFirstModelID,
  e2eLegacyFirstModelJobID,
  e2eModelID,
  e2ePagedHistoryJobID,
  e2ePagedHistoryLastAnswer,
  e2ePagedHistorySessionID,
  e2ePagedHistoryShareToken,
  e2ePassword,
  e2eUsername,
  installE2EAuthCookie,
} from '../fixtures/e2e-environment'

// These tests exercise Sophia's regular APIs with jobs in an isolated backend.
// Chat streaming uses an installed ACP AI Provider discovered by that backend.

const MODEL_ID = e2eModelID

type E2ERunInfo = {
  localMemory: string
}

type E2EGraphConfig = {
  nodes: Array<Record<string, unknown>>
  edges: Array<Record<string, unknown>>
  variables?: Record<string, string>
  disabledVars?: string[]
  runConfig?: Record<string, unknown>
  agentId?: string
  workdir?: string
}

async function openAppWithAuth(page: Page, path = '/') {
  await page.addInitScript(() => {
    localStorage.setItem('quartet-language', 'en')
  })
  await page.goto(path)
  await expect(page.getByTestId('auth-gate')).toHaveCount(0)
}

async function expectHomeReady(page: Page) {
  await expect(page.getByTestId('auth-gate')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: /ask anything/i })).toBeVisible()
}

async function expectAgentReady(page: Page) {
  await expect(page.getByTestId('group-chat-home')).toBeVisible()
}

async function getE2ERunInfo(): Promise<E2ERunInfo> {
  const runDir = process.env.QUARTET_E2E_RUN_DIR
  if (!runDir) throw new Error('QUARTET_E2E_RUN_DIR is not set; E2E global setup did not run')
  const raw = await fs.readFile(path.join(runDir, 'env.json'), 'utf8')
  return JSON.parse(raw) as E2ERunInfo
}

async function pathExists(filePath: string) {
  try {
    await fs.stat(filePath)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

// createInteractiveJob creates an interactive job through the public API.
async function createInteractiveJob(request: APIRequestContext, agentId = 'agent-1', title?: string) {
  const headers = e2eAuthHeaders()
  const res = await request.post('/api/v1/job/create', {
    headers,
    data: { aiProviderType: e2eAIProviderType, modelId: MODEL_ID, agentId, mode: 'interactive' },
  })
  expect(res.ok(), `job create failed: ${res.status()} ${await res.text()}`).toBeTruthy()
  const created = await res.json()
  expect(created.jobId).toMatch(/^job-/)
  if (title) {
    const titleRes = await request.put(`/api/v1/job/${created.jobId}/title`, { headers, data: { title } })
    expect(titleRes.ok()).toBeTruthy()
  }
  return { jobId: created.jobId as string, headers }
}

async function createAgent(request: APIRequestContext, title: string, workdir: string) {
  const headers = e2eAuthHeaders()
  const res = await request.post('/api/v1/agent/create', {
    headers,
    data: { title, description: 'E2E agent', workdir },
  })
  expect(res.ok(), `agent create failed: ${res.status()} ${await res.text()}`).toBeTruthy()
  const created = await res.json()
  expect(created.id).toMatch(/^agent-/)
  return { agentId: created.id as string, headers }
}

async function waitForJobStatus(request: APIRequestContext, jobId: string, headers: Record<string, string>, expected: string) {
  return await expect.poll(async () => {
    const res = await request.get(`/api/v1/job/${jobId}`, { headers })
    expect(res.ok(), `job get failed: ${res.status()} ${await res.text()}`).toBeTruthy()
    const job = await res.json()
    return job.status as string
  }, { timeout: 30_000 }).toBe(expected)
}

async function getJobSnapshot(request: APIRequestContext, jobId: string, headers: Record<string, string>) {
  const res = await request.get(`/api/v1/job/${jobId}`, { headers })
  expect(res.ok(), `job get failed: ${res.status()} ${await res.text()}`).toBeTruthy()
  return await res.json()
}

type E2EJobSummary = {
  id: string
  title: string
  updatedAt: number
  pinnedAt?: number
}

async function getJobSummaryFromList(request: APIRequestContext, agentId: string, jobId: string, headers: Record<string, string>) {
  const res = await request.get(`/api/v1/job/list?agentId=${encodeURIComponent(agentId)}&limit=100`, { headers })
  expect(res.ok(), `job list failed: ${res.status()} ${await res.text()}`).toBeTruthy()
  const list = await res.json()
  const summary = (list.jobs as E2EJobSummary[]).find((j) => j.id === jobId)
  expect(summary, `job ${jobId} missing from agent ${agentId} list`).toBeTruthy()
  return summary!
}

function waitForTimestampTick() {
  return new Promise((resolve) => setTimeout(resolve, 50))
}

test('boots isolated backend and frontend with a user session', async ({ page, request }, testInfo) => {
  const workdir = testInfo.outputPath('home-agent')
  const agentName = 'E2E Home Agent'
  await fs.mkdir(workdir, { recursive: true })
  await createAgent(request, agentName, workdir)
  await openAppWithAuth(page)
  await expectAgentReady(page)
  const groupChat = page.getByTestId('group-chat-home')
  const header = groupChat.getByTestId('home-header')
  await expect(header.getByRole('heading')).toHaveText('Main Agent')
  await expect(groupChat.getByRole('button', { name: 'All agents', exact: true })).toHaveCount(0)
  await expect(groupChat.getByRole('button', { name: 'New conversation', exact: true })).toHaveCount(0)
  const picker = groupChat.getByRole('group', { name: 'Select an agent' })
  const mentions = groupChat.getByRole('listbox', { name: 'Mention an agent' })
  const mainAgent = mentions.getByRole('option', { name: /^Main Agent/ })
  const composer = groupChat.getByRole('textbox', { name: 'Message' })
  await groupChat.getByRole('button', { name: 'Mention an agent' }).click()
  await expect(mainAgent).toBeVisible()
  await expect(composer).toBeFocused()
  await composer.press('Escape')
  await expect(mentions).toHaveCount(0)

  await composer.fill('Draft @sample')
  await expect(mentions.getByRole('option')).toHaveCount(0)
  await expect(composer).toHaveValue('Draft @sample')

  await composer.fill('Draft @Main')
  await expect(mainAgent).toBeVisible()
  await composer.press('Enter')
  await expect(composer).toHaveValue('Draft @Main Agent ')
  await expect(groupChat.locator('.composer-agent-mention')).toHaveText('@Main Agent')

  await header.getByRole('button', { name: 'Main Agent', exact: true }).click()
  await picker.getByRole('button', { name: agentName, exact: true }).click()
  await expect(header.getByRole('heading')).toHaveText(agentName)
  await expect(composer).toHaveValue('Draft ')
  await groupChat.locator('.group-chat-target').getByRole('button', { name: 'Close' }).click()
  await expect(header.getByRole('heading')).toHaveText('Main Agent')
})

test('group chat sends mentions in parallel and retries the failed Agent', async ({ page, request }, testInfo) => {
  const alphaDir = testInfo.outputPath('alpha')
  const betaDir = testInfo.outputPath('beta')
  await Promise.all([fs.mkdir(alphaDir, { recursive: true }), fs.mkdir(betaDir, { recursive: true })])
  await fs.writeFile(path.join(alphaDir, 'guide.md'), '# Guide\n')
  const alpha = await createAgent(request, 'Dispatch Alpha', alphaDir)
  const beta = await createAgent(request, 'Dispatch Beta', betaDir)
  const outgoing: Route[] = []
  const creates: string[] = []
  await page.route('**/api/v1/ai-provider/list', route => route.fulfill({
    json: { code: 0, job_enable: true, ai_provider_list: [{
      ai_provider_id: 'mention-e2e', type: 'mention-e2e', model_id: 'mention-model',
      display_name: 'Mention E2E', available: true,
    }] },
  }))
  await page.route('**/api/v1/job/create', route => {
    const { agentId } = route.request().postDataJSON()
    creates.push(agentId)
    return route.fulfill({ json: { jobId: 'mention-' + agentId } })
  })
  await page.route(url => url.pathname.startsWith('/api/v1/job/mention-') && url.pathname.endsWith('/message'),
    route => { outgoing.push(route) })
  const quote = {
    id: 'quote-e2e', jobId: 'quoted-job', sessionId: 'quoted-session', agentId: alpha.agentId,
    agent: { id: alpha.agentId, name: 'Dispatch Alpha' }, workdir: alphaDir, title: 'Quoted conversation',
    role: 'assistant', content: 'Original group reply', timestamp: Date.now(),
  }
  await page.route(url => url.pathname === '/api/v1/job/group-chat', route =>
    route.fulfill({ json: { messages: [quote], nextCursor: '', revision: 'mention-e2e' } }))
  await page.addInitScript((agentId) => {
    const older = { id: 'previous-workspace-prompt', ts: 1, content: 'Previous workspace message' }
    const newer = { id: 'previous-agent-prompt', ts: 2, content: 'Previous Agent message' }
    localStorage.setItem('quartet:sent_history:ws-retired', JSON.stringify([older]))
    localStorage.setItem('quartet:sent_history:' + agentId, JSON.stringify({ v: 1, items: [newer, older] }))
  }, beta.agentId)

  await openAppWithAuth(page)
  const groupChat = page.getByTestId('group-chat-home')
  await expect(groupChat.getByRole('heading', { name: 'Main Agent' })).toBeVisible()
  const composer = groupChat.getByRole('textbox', { name: 'Message' })
  await composer.fill('Review @Alpha')
  const mentionList = groupChat.getByRole('listbox', { name: 'Mention an agent' })
  await expect(mentionList.getByRole('option', { name: /Dispatch Alpha/ })).toBeVisible()
  await composer.press('Tab')
  await composer.pressSequentially('@Beta')
  await expect(mentionList.getByRole('option', { name: /Dispatch Beta/ })).toBeVisible()
  await composer.press('Enter')
  await expect(composer).toHaveValue('Review @Dispatch Alpha @Dispatch Beta ')
  await composer.pressSequentially('#guide')
  const guide = page.getByRole('option', { name: /guide\.md/ })
  await expect(guide).toBeVisible()
  await guide.click()
  await expect(composer).toHaveValue('Review @Dispatch Alpha @Dispatch Beta #guide.md ')
  const fileMention = groupChat.locator('.composer-file-mention')
  await expect(fileMention).toHaveText('#guide.md')
  const fileColor = await fileMention.evaluate(element => getComputedStyle(element).color)
  await expect(groupChat.locator('.chat-input-backdrop')).not.toHaveCSS('color', fileColor)

  await groupChat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => outgoing.length).toBe(2)
  expect(creates.sort()).toEqual([alpha.agentId, beta.agentId].sort())
  const success = outgoing.find(route => route.request().url().includes('mention-' + alpha.agentId))!
  const failure = outgoing.find(route => route.request().url().includes('mention-' + beta.agentId))!
  const alphaBody = success.request().postDataJSON()
  const betaBody = failure.request().postDataJSON()
  expect(alphaBody.messages[0].content).toBe(betaBody.messages[0].content)
  expect(alphaBody.messages[0].content).toMatch(/^Review \[#guide\.md\]\(file:\/\//)
  expect(alphaBody.clientMessageId).not.toBe(betaBody.clientMessageId)
  await Promise.all([
    success.fulfill({ json: { clientMessageId: alphaBody.clientMessageId } }),
    failure.fulfill({ status: 503, body: 'Beta temporarily unavailable' }),
  ])
  await expect(groupChat.getByRole('alert').filter({ hasText: 'Beta temporarily unavailable' })).toContainText('Dispatch Beta')
  await composer.press('Enter')
  await expect.poll(() => outgoing.length).toBe(3)
  expect(outgoing[2].request().url()).toBe(failure.request().url())
  expect(outgoing[2].request().postDataJSON()).toEqual(betaBody)
  expect(creates.filter(id => id === alpha.agentId)).toHaveLength(1)
  await outgoing[2].fulfill({ json: { clientMessageId: betaBody.clientMessageId } })
  await expect(composer).toHaveValue('')

  await composer.press('ArrowUp')
  await expect(composer).toHaveValue('Review #guide.md')
  await groupChat.getByTestId('home-header').getByRole('button', { name: 'Main Agent', exact: true }).click()
  await groupChat.getByRole('group', { name: 'Select an agent' })
    .getByRole('button', { name: 'Dispatch Beta', exact: true }).click()
  await composer.press('ArrowUp')
  await expect(composer).toHaveValue('Previous Agent message')
  await composer.press('ArrowUp')
  await expect(composer).toHaveValue('Previous workspace message')
  await composer.press('ArrowUp')
  await expect(composer).toHaveValue('Previous workspace message')
  await composer.press('ArrowDown')
  await expect(composer).toHaveValue('Previous Agent message')
  await composer.press('ArrowDown')
  await expect(composer).toHaveValue('Review #guide.md')
  await composer.press('ArrowDown')
  await expect(composer).toHaveValue('')

  await groupChat.getByRole('button', { name: 'Presets and history' }).click()
  await groupChat.getByRole('listbox', { name: 'Presets and history' })
    .getByRole('option', { name: 'Previous workspace message' }).click()
  await expect(composer).toHaveValue('Previous workspace message')
  await groupChat.locator('.group-chat-target').getByRole('button', { name: 'Close' }).click()

  await composer.fill('Draft @Beta')
  await expect(mentionList.getByRole('option', { name: /Dispatch Beta/ })).toBeVisible()
  await composer.press('Enter')
  await expect(composer).toHaveValue('Draft @Dispatch Beta ')
  const reply = groupChat.locator('.group-chat-message').filter({ hasText: quote.content })
  await reply.getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(composer).toHaveValue('Draft ')
  await composer.fill('Quoted @Alpha')
  await expect(mentionList).toHaveCount(0)
  await expect(groupChat.getByRole('button', { name: 'Mention an agent' })).toHaveCount(0)
  await expect(composer).toHaveValue('Quoted @Alpha')
})

test('running sessions reveal home replies and the task list opens the single-session view', async ({ page }) => {
  const session = {
    jobId: e2ePagedHistoryJobID,
    sessionId: e2ePagedHistorySessionID,
    agentId: 'agent-1',
    agent: { id: 'agent-1', name: 'Main Agent' },
    title: 'E2E Group Session',
    startedAt: Date.now(),
  }
  const reply = {
    ...session, id: 'group-chat-running-reply', role: 'assistant', state: 'streaming',
    content: 'Group chat active reply', timestamp: session.startedAt, replying: true,
  }
  const otherSession = { ...session, jobId: 'another-job', sessionId: 'another-session', title: 'E2E Other Session' }
  const otherReply = { ...reply, ...otherSession, id: 'other-reply', content: 'Other active reply' }
  const recentMessages = Array.from({ length: 85 }, (_, index) => ({
    ...session, id: `recent-${index}`, role: 'user', content: `Recent message ${index}`,
    timestamp: session.startedAt + index + 1,
  }))
  await page.route(requestUrl => requestUrl.pathname === '/api/v1/job/group-chat', route => {
    const requestedJobId = new URL(route.request().url()).searchParams.get('runningJobId')
    return route.fulfill({ json: {
      messages: requestedJobId === otherSession.jobId ? [otherReply] : [reply, ...recentMessages],
      runningSessions: [session, otherSession],
      nextCursor: '',
      revision: 'group-chat-link-fixture',
    } })
  })

  await openAppWithAuth(page)
  const homeUrl = page.url()
  const url = new URL(`/?jobId=${session.jobId}&sessionId=${session.sessionId}`, homeUrl).href
  const runningSessions = page.getByTestId('running-chat-sessions')
  const replyRow = page.getByRole('article').filter({ hasText: reply.content })
  await expect(replyRow).toHaveCount(0)
  await runningSessions.getByRole('button', { name: /E2E Group Session/ }).click()
  await expect(page).toHaveURL(homeUrl)
  await expect(replyRow).toBeInViewport()
  await expect(replyRow).toBeFocused()
  await expect(replyRow.getByRole('link', { name: 'Open conversation' })).toHaveAttribute('href', url)

  const [conversation] = await Promise.all([
    page.waitForEvent('popup'),
    replyRow.getByRole('link', { name: 'Open conversation' }).click(),
  ])
  await expect(conversation).toHaveURL(url)
  await expect(conversation.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()
  await expect(conversation.getByTestId('agent-footer').locator('.workdir-label')).toHaveText('Main Agent')

  await conversation.reload()
  await expect(conversation).toHaveURL(url)
  await expect(conversation.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()
  await conversation.getByRole('button', { name: 'Back to home' }).click()
  await expect(conversation).toHaveURL(homeUrl)
  await expectAgentReady(conversation)
  await conversation.close()
  await expectAgentReady(page)

  await runningSessions.getByRole('button', { name: 'View all' }).click()
  const allSessions = page.getByRole('dialog', { name: 'Running conversations' })
  await allSessions.getByRole('button', { name: otherSession.title }).click()
  const otherReplyRow = page.getByRole('article').filter({ hasText: otherReply.content })
  await expect(allSessions).toHaveCount(0)
  await expect(page).toHaveURL(homeUrl)
  await expect(otherReplyRow).toBeInViewport()
  await expect(otherReplyRow).toBeFocused()

  const previousSessionId = 'e2e-previous-session'
  await page.route(requestUrl => requestUrl.pathname === `/api/v1/job/${session.jobId}`, async route => {
    const response = await route.fetch()
    await route.fulfill({
      response,
      json: { ...await response.json(), groupChat: true, sessionIds: [previousSessionId, session.sessionId] },
    })
  })
  await page.route(requestUrl => requestUrl.pathname === `/api/v1/sessions/${session.sessionId}/messages`, async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), page: { hasMoreBefore: false } } })
  })
  let requestedPreviousHistory = false
  await page.route(requestUrl => requestUrl.pathname === `/api/v1/sessions/${previousSessionId}/messages`, route => {
    requestedPreviousHistory = true
    return route.fulfill({ json: { messages: [], page: { hasMoreBefore: false } } })
  })

  await page.getByTestId('task-list-button').click()
  await page.getByRole('dialog', { name: 'Task list' }).getByRole('link', { name: 'E2E Paged History Job' }).click()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', session.jobId)
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()
  expect(requestedPreviousHistory).toBe(false)
})

test('auth gate asks for credentials when the session cookie is absent', async ({ page }) => {
  await page.context().clearCookies()
  await page.goto('/')

  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'login')
  await expect(page.getByTestId('auth-gate-submit-button')).toBeDisabled()

  await page.getByTestId('auth-gate-username').fill(e2eUsername)
  await page.getByTestId('auth-gate-password').fill(e2ePassword)
  await expect(page.getByTestId('auth-gate-submit-button')).toBeEnabled()
  await page.getByTestId('auth-gate-submit-button').click()

  await expectAgentReady(page)
  await expect.poll(async () => (await page.context().cookies()).some((cookie) => cookie.name === 'quartet_session')).toBe(true)
})

test('auth gate rejects a wrong password and recovers with valid credentials', async ({ page }) => {
  await page.context().clearCookies()
  await page.goto('/')
  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'login')
  await page.getByTestId('auth-gate-username').fill(e2eUsername)
  await page.getByTestId('auth-gate-password').fill('wrong-password1')
  await page.getByTestId('auth-gate-submit-button').click()
  await expect(page.getByText(/invalid username or password/)).toBeVisible()
  await page.getByTestId('auth-gate-password').fill(e2ePassword)
  await page.getByTestId('auth-gate-submit-button').click()
  await expectAgentReady(page)
  await installE2EAuthCookie(page)
})

test('private APIs require the session cookie and CSRF token', async ({ request }) => {
  const unauthenticated = await request.get('/api/v1/auth/me', {
    headers: { Cookie: '', 'X-CSRF-Token': '' },
  })
  expect(unauthenticated.status()).toBe(401)
  expect(await unauthenticated.text()).toContain('authentication required')

  const missingCSRF = await request.post('/api/v1/auth/logout', {
    headers: { 'X-CSRF-Token': '' },
  })
  expect(missingCSRF.status()).toBe(403)
  expect(await missingCSRF.text()).toContain('invalid CSRF token')

  const legacyHeader = await request.get('/api/v1/auth/me', {
    headers: { Cookie: '', 'X-CSRF-Token': '', 'X-AI_PROVIDER-AUTH': 'legacy-token-must-not-work' },
  })
  expect(legacyHeader.status()).toBe(401)
})

test('legacy Loop job creation and control routes stay removed', async ({ request }) => {
  const headers = e2eAuthHeaders()
  const create = await request.post('/api/v1/job/create', {
    headers,
    data: { aiProviderType: e2eAIProviderType, modelId: MODEL_ID, agentId: 'agent-1', mode: 'loop' },
  })
  expect(create.status()).toBe(400)
  expect(await create.text()).toContain('mode must be interactive')

  const interactive = await createInteractiveJob(request)
  const start = await request.post(`/api/v1/job/${interactive.jobId}/start`, { headers })
  expect(start.status()).toBe(404)

  const templates = await request.get('/api/v1/template/list', { headers })
  expect(templates.status()).toBe(404)
})

test('RBAC applies immediately through forced password change and logout', async ({ request }) => {
  const suffix = Date.now().toString(36)
  const username = `viewer-${suffix}`
  const temporaryPassword = `temporary-${suffix}-1`
  const permanentPassword = `permanent-${suffix}-2`

  const createRole = await request.post('/api/v1/roles', {
    data: {
      name: `Agent reader ${suffix}`,
      description: 'E2E agent-only role',
      permissions: ['agent.read'],
    },
  })
  expect(createRole.ok(), await createRole.text()).toBeTruthy()
  const createdRole = (await createRole.json()).role as { id: string; version: number }
  const roleID = createdRole.id

  const createUser = await request.post('/api/v1/users', {
    data: { username, displayName: username, password: temporaryPassword, roleIds: [roleID] },
  })
  expect(createUser.ok(), await createUser.text()).toBeTruthy()
  const userID = (await createUser.json()).user.id as string

  const login = await request.post('/api/v1/auth/login', {
    data: { username, password: temporaryPassword },
  })
  expect(login.ok(), await login.text()).toBeTruthy()
  const loginPrincipal = await login.json() as { csrfToken: string; user: { mustChangePassword: boolean } }
  expect(loginPrincipal.user.mustChangePassword).toBe(true)
  const loginCookie = login.headers()['set-cookie']?.match(/quartet_session=([^;]+)/)?.[1]
  expect(loginCookie).toBeTruthy()

  const temporaryHeaders = {
    Cookie: `quartet_session=${loginCookie}`,
    'X-CSRF-Token': loginPrincipal.csrfToken,
  }
  const blockedBeforePasswordChange = await request.get('/api/v1/agent/list', { headers: temporaryHeaders })
  expect(blockedBeforePasswordChange.status()).toBe(403)
  expect(await blockedBeforePasswordChange.text()).toContain('password change required')

  const changePassword = await request.put('/api/v1/auth/password', {
    headers: temporaryHeaders,
    data: { currentPassword: temporaryPassword, newPassword: permanentPassword },
  })
  expect(changePassword.ok(), await changePassword.text()).toBeTruthy()
  const principal = await changePassword.json() as { csrfToken: string; user: { mustChangePassword: boolean } }
  expect(principal.user.mustChangePassword).toBe(false)
  const sessionCookie = changePassword.headers()['set-cookie']?.match(/quartet_session=([^;]+)/)?.[1]
  expect(sessionCookie).toBeTruthy()
  const userHeaders = { Cookie: `quartet_session=${sessionCookie}`, 'X-CSRF-Token': principal.csrfToken }

  expect((await request.get('/api/v1/agent/list', { headers: userHeaders })).ok()).toBe(true)
  const deniedJobs = await request.get('/api/v1/job/list', { headers: userHeaders })
  expect(deniedJobs.status()).toBe(403)
  expect(await deniedJobs.text()).toContain('job.read is required')

  const updateRole = await request.put(`/api/v1/roles/${roleID}`, {
    data: {
      version: createdRole.version,
      name: `Agent reader ${suffix}`,
      description: 'E2E agent and job reader role',
      permissions: ['job.read', 'agent.read'],
    },
  })
  expect(updateRole.ok(), await updateRole.text()).toBeTruthy()
  expect((await request.get('/api/v1/job/list', { headers: userHeaders })).ok()).toBe(true)

  expect((await request.post('/api/v1/auth/logout', { headers: userHeaders })).ok()).toBe(true)
  expect((await request.get('/api/v1/auth/me', { headers: userHeaders })).status()).toBe(401)

  const relogin = await request.post('/api/v1/auth/login', { data: { username, password: permanentPassword } })
  expect(relogin.ok(), await relogin.text()).toBeTruthy()
  const reloginPrincipal = await relogin.json() as { csrfToken: string }
  const reloginCookie = relogin.headers()['set-cookie']?.match(/quartet_session=([^;]+)/)?.[1]
  expect(reloginCookie).toBeTruthy()
  const reloginHeaders = { Cookie: `quartet_session=${reloginCookie}`, 'X-CSRF-Token': reloginPrincipal.csrfToken }

  const currentUser = await request.get(`/api/v1/users/${userID}`)
  expect(currentUser.ok(), await currentUser.text()).toBeTruthy()
  const currentVersion = (await currentUser.json()).user.version as number
  expect((await request.put(`/api/v1/users/${userID}`, { data: { version: currentVersion, status: 'disabled' } })).ok()).toBe(true)
  expect((await request.get('/api/v1/auth/me', { headers: reloginHeaders })).status()).toBe(401)

  const disabledUser = await request.get(`/api/v1/users/${userID}`)
  expect(disabledUser.ok(), await disabledUser.text()).toBeTruthy()
  const disabledVersion = (await disabledUser.json()).user.version as number
  expect((await request.delete(`/api/v1/users/${userID}`, { data: { version: disabledVersion } })).ok()).toBe(true)
  const updatedRoleVersion = (await updateRole.json()).role.version as number
  expect((await request.delete(`/api/v1/roles/${roleID}`, { data: { version: updatedRoleVersion } })).ok()).toBe(true)
})

test('admin can create a role and user in the UI and the user completes forced password change', async ({ page, request }) => {
  const suffix = Date.now().toString(36)
  const roleName = `Browser Reader ${suffix}`
  const username = `browser-${suffix}`
  const temporaryPassword = `temporary-${suffix}-1`
  const permanentPassword = `permanent-${suffix}-2`

  await openAppWithAuth(page)
  await page.getByTestId('settings-open-button').click()
  await expect(page.locator('[data-settings-tab="roles"]')).toHaveCount(0)
  await expect(page.locator('[data-settings-tab="users"]')).toHaveCount(0)
  await page.locator('[data-settings-tab="account"]').click()
  await expect(page.locator('[data-settings-subtab="account"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="general"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="roles"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="users"]')).toBeVisible()
  await page.locator('[data-settings-subtab="roles"]').click()
  await page.getByTestId('role-name-input').fill(roleName)
  await page.locator('[data-permission-id="agent.read"]').check()
  const roleCreated = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/roles',
  )
  await page.getByTestId('role-save-button').click()
  expect((await roleCreated).ok()).toBe(true)
  await expect(page.locator('.auth-admin-list button').filter({ hasText: roleName })).toBeVisible()

  await page.locator('[data-settings-subtab="users"]').click()
  await page.getByTestId('user-username-input').fill(username)
  await page.getByTestId('user-display-name-input').fill(`Browser user ${suffix}`)
  await page.getByTestId('user-password-input').fill(temporaryPassword)
  await page.locator('[data-role-id="member"]').uncheck()
  const rolesResponse = await request.get('/api/v1/roles')
  expect(rolesResponse.ok(), await rolesResponse.text()).toBeTruthy()
  const browserRole = ((await rolesResponse.json()).roles as Array<{ id: string; name: string }>).find((role) => role.name === roleName)
  expect(browserRole).toBeTruthy()
  await page.locator(`[data-role-id="${browserRole!.id}"]`).check()
  const userCreated = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/users',
  )
  await page.getByTestId('user-create-button').click()
  expect((await userCreated).ok()).toBe(true)
  await expect(page.locator('.auth-admin-list button').filter({ hasText: username })).toBeVisible()

  await page.locator('[data-settings-subtab="roles"]').click()
  await expect(page.locator('.auth-admin-list button').filter({ hasText: roleName })).toContainText('1 个用户')

  await page.context().clearCookies()
  await page.reload()
  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'login')

  await page.getByTestId('auth-gate-username').fill(username)
  await page.getByTestId('auth-gate-password').fill(temporaryPassword)
  await page.getByTestId('auth-gate-submit-button').click()
  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'changePassword')
  await page.getByTestId('auth-gate-current-password').fill(temporaryPassword)
  await page.getByTestId('auth-gate-new-password').fill(permanentPassword)
  await page.getByTestId('auth-gate-change-password').click()
  await expectAgentReady(page)

  await page.getByTestId('settings-open-button').click()
  await expect(page.locator('[data-settings-tab="account"]')).toBeVisible()
  await expect(page.locator('[data-settings-tab="users"]')).toHaveCount(0)
  await expect(page.locator('[data-settings-tab="roles"]')).toHaveCount(0)
  await page.locator('[data-settings-tab="account"]').click()
  await expect(page.locator('[data-settings-subtab="account"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="general"]')).toHaveCount(0)
  await expect(page.locator('[data-settings-subtab="users"]')).toHaveCount(0)
  await expect(page.locator('[data-settings-subtab="roles"]')).toHaveCount(0)
  await expect(page.getByTestId('settings-content').getByRole('button', { name: 'Sign out' })).toHaveCount(0)
  await page.getByTestId('settings-modal').locator('footer').getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'login')

  // The browser and API fixtures start with the same administrator session.
  // Logging out through the UI correctly revokes it, so obtain a fresh admin
  // session for fixture cleanup instead of weakening the logout assertion.
  const adminLogin = await request.post('/api/v1/auth/login', {
    data: { username: e2eUsername, password: e2ePassword },
  })
  expect(adminLogin.ok(), await adminLogin.text()).toBeTruthy()
  const adminPrincipal = await adminLogin.json() as { csrfToken: string }
  const adminCookie = adminLogin.headers()['set-cookie']?.match(/quartet_session=([^;]+)/)?.[1]
  expect(adminCookie).toBeTruthy()
  const adminHeaders = { Cookie: `quartet_session=${adminCookie}`, 'X-CSRF-Token': adminPrincipal.csrfToken }

  const users = await request.get('/api/v1/users', { headers: adminHeaders })
  expect(users.ok(), await users.text()).toBeTruthy()
  const user = ((await users.json()).users as Array<{ id: string; username: string; version: number }>).find((item) => item.username === username)
  expect(user).toBeTruthy()
  expect((await request.delete(`/api/v1/users/${user!.id}`, { headers: adminHeaders, data: { version: user!.version } })).ok()).toBe(true)
  const roles = await request.get('/api/v1/roles', { headers: adminHeaders })
  expect(roles.ok(), await roles.text()).toBeTruthy()
  const role = ((await roles.json()).roles as Array<{ id: string; name: string; version: number }>).find((item) => item.name === roleName)
  expect(role).toBeTruthy()
  expect((await request.delete(`/api/v1/roles/${role!.id}`, { headers: adminHeaders, data: { version: role!.version } })).ok()).toBe(true)
})

test('auth gate shows probe failure and retry can recover in a real browser', async ({ page }) => {
  // React StrictMode may run the mount effect twice in development. Fail the
  // first two health probes so the gate remains on the probe-failed branch
  // until the user-visible Retry action is clicked.
  let remainingFailedHealthProbes = 2
  await page.route('**/api/v1/health', async (route) => {
    if (remainingFailedHealthProbes > 0) {
      remainingFailedHealthProbes -= 1
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'e2e injected health probe failure' }),
      })
      return
    }
    await route.fallback()
  })

  await page.addInitScript(() => {
    localStorage.setItem('quartet-language', 'en')
  })

  await page.goto('/')

  await expect(page.getByTestId('auth-gate')).toHaveAttribute('data-stage', 'probeFailed')
  await expect(page.getByTestId('auth-gate-retry-button')).toBeVisible()

  await page.getByTestId('auth-gate-retry-button').click()

  await expectAgentReady(page)
})

test('settings opens without resizing the agent while its content loads', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { promise: settingsModuleReady, resolve: releaseSettingsModule } = Promise.withResolvers<void>()
  await page.route(url => url.pathname.endsWith('/settings/GeneralSettings.tsx'), async (route) => {
    await settingsModuleReady
    await route.continue()
  })

  await openAppWithAuth(page)
  const settingsButton = page.getByTestId('settings-open-button')
  const modal = page.getByTestId('settings-modal')
  const agent = page.locator('.app-main')
  const title = page.getByTestId('home-header').getByRole('heading')
  await expect(settingsButton).toBeVisible()
  await expect(title).toBeVisible()
  const [settingsBounds, titleBounds, agentBounds] = await Promise.all([
    settingsButton.boundingBox(), title.boundingBox(), agent.boundingBox(),
  ])
  expect(settingsBounds!.x).toBeGreaterThan(titleBounds!.x + titleBounds!.width)
  expect(settingsBounds!.y).toBeLessThanOrEqual(titleBounds!.y)
  expect(settingsBounds!.y + settingsBounds!.height).toBeGreaterThanOrEqual(titleBounds!.y + titleBounds!.height)

  try {
    await settingsButton.click()
    await expect(modal.getByRole('status')).toHaveText('Loading...')
    expect(await agent.boundingBox()).toEqual(agentBounds)

    await modal.getByTestId('settings-close-button').click()
    await expect(modal).toHaveCount(0)
  } finally {
    releaseSettingsModule()
  }

  await settingsButton.click()
  await expect(modal.getByTestId('settings-language-select')).toBeVisible()
  expect(await agent.boundingBox()).toEqual(agentBounds)
})

test('switches language from settings in real browser', async ({ page }) => {
  await openAppWithAuth(page)

  await page.getByTestId('settings-open-button').click()
  const settings = page.getByTestId('settings-modal')
  await expect(settings).toBeVisible()
  await expect(settings.getByRole('button', { name: 'AI Providers', exact: true })).toBeVisible()
  await expect(page.getByTestId('settings-content')).toHaveAttribute('data-active-tab', 'general')
  await expect(page.getByTestId('settings-language-select')).toHaveValue('en')

  await page.getByTestId('settings-language-select').selectOption('zh')

  await expect(page.getByTestId('settings-modal')).toContainText('设置')
  await expect(settings.getByRole('button', { name: 'AI 提供商', exact: true })).toBeVisible()
  await expect(page.getByTestId('settings-content')).toContainText('用户配置')
  await expect(page.getByTestId('settings-language-select')).toHaveValue('zh')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh')
  await expect.poll(async () => page.evaluate(() => localStorage.getItem('quartet-language'))).toBe('zh')

  await expect(page.locator('[data-settings-tab="lark"]')).toHaveCount(0)
  await expect(page.locator('[data-settings-tab="wechat"]')).toHaveCount(0)
  await page.locator('[data-settings-tab="notifications"]').click()
  await expect(page.locator('[data-settings-subtab="lark"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="wechat"]')).toBeVisible()
  await expect(page.locator('[data-settings-subtab="apns"]')).toBeVisible()
  await expect(page.getByTestId('settings-content')).toHaveAttribute('data-active-tab', 'lark')
  await page.locator('[data-settings-subtab="wechat"]').click()
  await expect(page.getByTestId('settings-content')).toHaveAttribute('data-active-tab', 'wechat')
  await expect(page.getByTestId('settings-modal').locator('footer').getByRole('button', { name: '退出登录' })).toBeVisible()
})

test('keeps composing text and does not send when Enter is pressed during IME composition', async ({ page }) => {
  let createJobRequests = 0
  await page.route('**/api/v1/job/create', async (route) => {
    createJobRequests += 1
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'chat input IME composition test should not create a job' }),
    })
  })

  await openAppWithAuth(page)

  await showNewConversation(page)
  const input = page.getByRole('textbox', { name: /ask anything/i })
  await input.fill('拼')
  await input.focus()
  await input.dispatchEvent('compositionstart', { data: '拼' })
  await input.dispatchEvent('compositionupdate', { data: '拼' })
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, isComposing: true })

  await expect(input).toHaveValue('拼')
  await expect.poll(() => createJobRequests).toBe(0)

  await input.dispatchEvent('compositionend', { data: '拼' })
  await page.keyboard.press('Enter')
  await expect.poll(() => createJobRequests).toBe(1)
})

test('task list switches between jobs from home and chat', async ({ page, request }, testInfo) => {
  // Create real jobs through the business API; ordering is by creation time.
  const first = await createInteractiveJob(request, 'agent-1', 'E2E Real Job One')
  const second = await createInteractiveJob(request, 'agent-1', 'E2E Real Job Two')
  const workdir = testInfo.outputPath('task-list-agent')
  await fs.mkdir(workdir, { recursive: true })
  const agent = await createAgent(request, 'E2E Task List Agent', workdir)
  const other = await createInteractiveJob(request, agent.agentId, 'E2E Other Agent Job')

  await openAppWithAuth(page, '/?agentId=agent-1')
  await showNewConversation(page)
  const trigger = page.getByTestId('task-list-button')
  const dialog = page.getByRole('dialog', { name: 'Task list' })
  await expect(dialog).toBeHidden()
  await trigger.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.system-stats-rings, .connection-indicator')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await dialog.getByRole('combobox', { name: 'Filter by agent' }).selectOption('agent-1')
  const history = page.getByTestId('home-job-history')
  await expect(history).toBeVisible()
  const rows = history.locator('.home-job-history-rows').first()
  await expect(rows).toHaveCSS('grid-template-columns', /^[\d.]+px [\d.]+px$/)

  for (const job of [first, second]) {
    const item = page.locator(`[data-testid="home-job-history-row"][data-job-id="${job.jobId}"]`)
    await expect(item).toBeVisible()
    await expect(item.getByRole('link')).toHaveAttribute('href', new RegExp(`jobId=${job.jobId}(?:&|$)`))
    await expect(item.getByRole('link')).not.toHaveAttribute('href', /[?&]agentId=/)
    await expect(item.locator('.home-job-history-row-status-icon')).toBeVisible()
  }

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(rows).toHaveCSS('grid-template-columns', /^[\d.]+px$/)
  await page.locator(`[data-testid="home-job-history-row"][data-job-id="${second.jobId}"]`).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', second.jobId)
  await expect(page.getByTestId('job-chat-header')).toContainText('E2E Real Job Two')

  const chatTrigger = page.getByTestId('job-chat-header').getByTestId('task-list-button')
  await chatTrigger.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(chatTrigger).toBeFocused()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', second.jobId)

  await chatTrigger.click()
  const filter = dialog.getByRole('combobox', { name: 'Filter', exact: true })
  await expect(filter).toHaveValue('agent-1')
  await filter.selectOption(agent.agentId)
  await dialog.getByRole('link', { name: 'E2E Other Agent Job' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', other.jobId)
  await expect(page).toHaveURL(url => url.searchParams.get('jobId') === other.jobId && !url.searchParams.has('agentId'))
  await page.goBack()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', second.jobId)
})

test('home resumes the last opened conversation in each agent', async ({ page, request }, testInfo) => {
  const studioPath = testInfo.outputPath('studio')
  const labPath = testInfo.outputPath('lab')
  await Promise.all([fs.mkdir(studioPath, { recursive: true }), fs.mkdir(labPath, { recursive: true })])
  const studio = await createAgent(request, 'E2E Conversation Studio', studioPath)
  const lab = await createAgent(request, 'E2E Conversation Lab', labPath)
  const studioChat = await createInteractiveJob(request, studio.agentId, 'E2E Studio Conversation')
  await createInteractiveJob(request, studio.agentId, 'E2E Unopened Studio Conversation')
  const labChat = await createInteractiveJob(request, lab.agentId, 'E2E Lab Conversation')

  await openAppWithAuth(page, `/?agentId=${studio.agentId}`)
  await page.getByTestId('task-list-button').click()
  await page.getByRole('combobox', { name: 'Filter by agent' }).selectOption(studio.agentId)
  await page.locator(`[data-testid="home-job-history-row"][data-job-id="${studioChat.jobId}"]`).click()
  const header = page.getByTestId('job-chat-header')
  await expect(header).toContainText('E2E Studio Conversation')

  await page.goto(`/?agentId=${studio.agentId}`)
  await expect(header).toContainText('E2E Studio Conversation')

  const switchAgent = async (agentId: string) => {
    const footer = page.getByTestId('agent-footer')
    await expect(footer).toHaveClass(/\bswitchable\b/)
    await expect(footer).not.toHaveClass(/\bdisabled\b/)
    await footer.click()
    await page.locator(`[data-testid="agent-switch-item"][data-agent-id="${agentId}"]`).click()
  }
  await switchAgent(lab.agentId)
  await expectHomeReady(page)
  await expect(page.getByTestId('agent-footer')).toContainText('E2E Conversation Lab')
  await expect(page.getByTestId('home-header').getByRole('heading')).toHaveText('E2E Conversation Lab')

  await page.goto(`/?agentId=${studio.agentId}&jobId=${labChat.jobId}`)
  await expect(header).toContainText('E2E Lab Conversation')
  await expect(page.getByTestId('agent-footer')).toHaveAttribute('data-agent-id', lab.agentId)
  await expect(page).toHaveURL(url => url.searchParams.get('jobId') === labChat.jobId && !url.searchParams.has('agentId'))
  await switchAgent(studio.agentId)
  await expect(header).toContainText('E2E Studio Conversation')
  await switchAgent(lab.agentId)
  await expect(header).toContainText('E2E Lab Conversation')

  const creates: string[] = []
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/job/create') creates.push(req.url())
  })
  await page.getByRole('button', { name: 'New Chat', exact: true }).click()
  await expect(page).toHaveURL(url => url.searchParams.get('agentId') === lab.agentId
    && url.searchParams.get('view') === 'newConversation' && !url.searchParams.has('jobId'))
  const provider = page.getByRole('button', { name: 'Select AI Provider', exact: true })
  await provider.click()
  await expect(provider).toHaveAttribute('aria-expanded', 'true')
  expect(creates).toHaveLength(0)
  await page.goBack()
  await expect(header).toContainText('E2E Lab Conversation')

  await page.getByRole('button', { name: 'Back to home' }).click()
  await expectHomeReady(page)
  await expect(page).toHaveURL(url => url.searchParams.get('view') === 'newConversation')
  await page.reload()
  await expectHomeReady(page)

  const deleted = await request.delete(`/api/v1/job/${labChat.jobId}`, { headers: labChat.headers })
  expect(deleted.ok(), await deleted.text()).toBeTruthy()
  await page.goto(`/?agentId=${lab.agentId}`)
  await expect(page.getByTestId('job-missing-notice')).toContainText('HTTP 404')
  await expectHomeReady(page)
  await page.reload()
  await expectHomeReady(page)
  await expect(page.getByTestId('job-missing-notice')).toHaveCount(0)
})

test('agent link loads a Session when the browser has no conversation history', async ({ page, request }) => {
  const stale = await createInteractiveJob(request, 'agent-1', 'E2E Deleted Home Conversation')
  const template = { agentId: 'agent-1', mode: 'interactive', sessionCount: 1 }
  const latest = { ...template, id: e2ePagedHistoryJobID, updatedAt: 100 }
  await page.route(url => url.pathname === '/api/v1/job/list' && url.searchParams.get('agentId') === 'agent-1', route => {
    expect(route.request().url()).toContain('excludeScheduled=true')
    const cursor = new URL(route.request().url()).searchParams.get('cursor')
    return route.fulfill({ json: cursor === 'next-page' ? { jobs: [latest] } : {
      jobs: [
        { ...template, id: 'job-older-pinned-fixture', updatedAt: 90, pinnedAt: 90 },
        { ...template, id: 'job-empty-fixture', updatedAt: 130, sessionCount: 0 },
        { ...template, id: 'job-scheduled-fixture', updatedAt: 120, scheduleId: 'schedule-fixture' },
        { ...template, id: 'job-graph-fixture', updatedAt: 110, mode: 'graph' },
      ],
      hasMore: true,
      nextCursor: 'next-page',
    } })
  })

  const agentLink = '/?agentId=agent-1'
  const chat = page.getByTestId('job-chat')
  await openAppWithAuth(page, '/?workspaceId=ws-1')
  await expect(chat).toHaveAttribute('data-job-id', latest.id)
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()

  // Older clients used this same agent URL for the empty composer.
  await page.getByRole('button', { name: 'Back to home' }).click()
  await expectHomeReady(page)
  await page.evaluate(link => history.replaceState({ newConversation: true }, '', link), agentLink)
  await page.reload()
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Back to home' }).click()
  await expectHomeReady(page)
  await page.evaluate(link => {
    history.replaceState({ newConversation: true }, '', link)
    history.pushState({}, '', link + '&view=newConversation')
  }, agentLink)
  await page.goBack()
  await expect(chat).toHaveAttribute('data-job-id', latest.id)
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()

  await page.goto(`${agentLink}&jobId=${stale.jobId}`)
  await expect(page.getByTestId('job-chat-header')).toContainText('E2E Deleted Home Conversation')
  const deleted = await request.delete(`/api/v1/job/${stale.jobId}`, { headers: stale.headers })
  expect(deleted.ok(), await deleted.text()).toBeTruthy()
  await page.goto(agentLink)
  await expect(page.getByTestId('job-missing-notice')).toContainText('HTTP 404')
  await expect(chat).toHaveAttribute('data-job-id', latest.id)
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()

  await page.goto(`/?workspaceId=ws-1&jobId=${latest.id}&sessionId=${e2ePagedHistorySessionID}`)
  await expect(page).toHaveURL(url => url.searchParams.get('jobId') === latest.id &&
    url.searchParams.get('sessionId') === e2ePagedHistorySessionID && !url.searchParams.has('agentId') && !url.searchParams.has('workspaceId'))
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()

  await page.context().clearCookies()
  await page.goto(`/?workspaceId=ws-1&jobId=${latest.id}&shareToken=${e2ePagedHistoryShareToken}`)
  await expect(page).toHaveURL(url => url.searchParams.get('shareToken') === e2ePagedHistoryShareToken &&
    url.searchParams.get('jobId') === latest.id && !url.searchParams.has('workspaceId'))
  await expect(page.getByText('From Main Agent', { exact: true })).toBeVisible()
  await expect(page.getByText(e2ePagedHistoryLastAnswer, { exact: true })).toBeVisible()
})

test('startup load backfills legacy job FirstModelID into job list summaries', async ({ request }) => {
  const headers = e2eAuthHeaders()

  const detail = await getJobSnapshot(request, e2eLegacyFirstModelJobID, headers)
  expect(detail.firstModelId).toBe(e2eLegacyFirstModelID)

  const listRes = await request.get('/api/v1/job/list?agentId=agent-1&limit=100', { headers })
  expect(listRes.ok(), `job list failed: ${listRes.status()} ${await listRes.text()}`).toBeTruthy()
  const list = await listRes.json()
  const summary = (list.jobs as Array<{ id: string; modelId?: string; sessionCount?: number }>)
    .find((job) => job.id === e2eLegacyFirstModelJobID)
  expect(summary).toBeTruthy()
  expect(summary?.modelId).toBe(e2eLegacyFirstModelID)
  expect(summary?.sessionCount).toBe(2)
})

test('startup load reconciles interrupted running jobs and persists the repair', async ({ request }) => {
  const headers = e2eAuthHeaders()

  const detail = await getJobSnapshot(request, e2eInterruptedRunningJobID, headers)
  expect(detail.status).toBe('failed')
  expect(detail.progress?.lastError).toBe('interrupted: process restarted while running')
  expect(detail.progress).toBeTruthy()

  const { localMemory } = await getE2ERunInfo()
  const raw = await fs.readFile(
    path.join(localMemory, 'sophia', 'data', 'jobs', e2eInterruptedRunningJobID, '.meta', 'job.json'),
    'utf8',
  )
  const persisted = JSON.parse(raw)
  expect(persisted.status).toBe('failed')
  expect(persisted.progress?.lastError).toBe('interrupted: process restarted while running')
})

test('home job history rename persists through the real API', async ({ page, request }) => {
  const headers = e2eAuthHeaders()
  const job = await createInteractiveJob(request, 'agent-1', 'E2E Rename Source')

  await openAppWithAuth(page, '/?agentId=agent-1')
  await showNewConversation(page)
  await page.getByTestId('task-list-button').click()
  const item = page.locator(`[data-testid="home-job-history-row"][data-job-id="${job.jobId}"]`)
  await expect(item).toBeVisible()
  await item.click()
  await expect(page.getByTestId('job-chat')).toHaveAttribute('data-job-id', job.jobId)

  await page.getByTestId('job-title-edit-button').click()
  const renameInput = page.getByTestId('job-title-input')
  await expect(renameInput).toBeVisible()
  const renamedTitle = 'E2E Renamed Title'
  await renameInput.fill(renamedTitle)
  await renameInput.press('Enter')
  await expect(page.getByTestId('job-chat-header')).toContainText(renamedTitle)

  const listRes = await request.get('/api/v1/job/list?agentId=agent-1&limit=10', { headers })
  expect(listRes.ok()).toBeTruthy()
  const list = await listRes.json()
  expect(list.jobs.find((j: { id: string }) => j.id === job.jobId)?.title).toBe(renamedTitle)

  // Empty rename keeps the prior title.
  await page.getByTestId('job-title-edit-button').click()
  await expect(renameInput).toBeVisible()
  await renameInput.fill('   ')
  await renameInput.press('Enter')
  await expect(page.getByTestId('job-title-error')).toContainText('Title cannot be empty')
  await page.getByTestId('job-title-cancel-button').click()
  await expect(page.getByTestId('job-chat-header')).toContainText(renamedTitle)
})

test('job list ETag changes after list-affecting mutations', async ({ request }) => {
  const headers = e2eAuthHeaders()
  const job = await createInteractiveJob(request, 'agent-1', 'E2E List Version Source')

  const firstList = await request.get('/api/v1/job/list?agentId=agent-1&limit=25', { headers })
  expect(firstList.ok(), `initial job list failed: ${firstList.status()} ${await firstList.text()}`).toBeTruthy()
  const firstETag = firstList.headers()['etag']
  expect(firstETag).toBeTruthy()
  const firstBody = await firstList.json()
  const firstVersion = firstBody.version as number
  expect(firstBody.jobs.find((j: { id: string }) => j.id === job.jobId)?.title).toBe('E2E List Version Source')

  const cachedList = await request.get('/api/v1/job/list?agentId=agent-1&limit=25', {
    headers: { ...headers, 'If-None-Match': firstETag },
  })
  expect(cachedList.status()).toBe(304)

  const renamedTitle = 'E2E List Version Renamed'
  const renameRes = await request.put(`/api/v1/job/${job.jobId}/title`, { headers, data: { title: renamedTitle } })
  expect(renameRes.ok(), `rename failed: ${renameRes.status()} ${await renameRes.text()}`).toBeTruthy()

  const staleCachedList = await request.get('/api/v1/job/list?agentId=agent-1&limit=25', {
    headers: { ...headers, 'If-None-Match': firstETag },
  })
  expect(staleCachedList.ok(), `stale ETag should revalidate: ${staleCachedList.status()} ${await staleCachedList.text()}`).toBeTruthy()
  const secondETag = staleCachedList.headers()['etag']
  expect(secondETag).toBeTruthy()
  expect(secondETag).not.toBe(firstETag)
  const secondBody = await staleCachedList.json()
  expect(secondBody.version).toBeGreaterThan(firstVersion)
  expect(secondBody.jobs.find((j: { id: string }) => j.id === job.jobId)?.title).toBe(renamedTitle)

  const freshCachedList = await request.get('/api/v1/job/list?agentId=agent-1&limit=25', {
    headers: { ...headers, 'If-None-Match': secondETag },
  })
  expect(freshCachedList.status()).toBe(304)
})

test('pinning a job updates UpdatedAt and invalidates the real job list cache', async ({ request }) => {
  const headers = e2eAuthHeaders()
  const { localMemory } = await getE2ERunInfo()
  const workdir = path.join(localMemory, `e2e-pin-api-${Date.now()}`)
  await fs.mkdir(workdir, { recursive: true })
  const agent = await createAgent(request, 'E2E Pin API Agent', workdir)
  const job = await createInteractiveJob(request, agent.agentId, 'E2E Pin API Target')
  const listURL = `/api/v1/job/list?agentId=${encodeURIComponent(agent.agentId)}&limit=100`

  const firstList = await request.get(listURL, { headers })
  expect(firstList.ok(), `initial job list failed: ${firstList.status()} ${await firstList.text()}`).toBeTruthy()
  const firstETag = firstList.headers()['etag']
  expect(firstETag).toBeTruthy()
  const firstBody = await firstList.json()
  const before = (firstBody.jobs as E2EJobSummary[]).find((j) => j.id === job.jobId)
  expect(before).toBeTruthy()
  expect(before?.pinnedAt || 0).toBe(0)

  await waitForTimestampTick()
  const pinRes = await request.put(`/api/v1/job/${job.jobId}/pin`, { headers, data: { pinned: true } })
  expect(pinRes.ok(), `pin failed: ${pinRes.status()} ${await pinRes.text()}`).toBeTruthy()
  const pinBody = await pinRes.json() as { pinned: boolean; pinnedAt: number; updatedAt: number }
  expect(pinBody.pinned).toBe(true)
  expect(pinBody.pinnedAt).toBeGreaterThan(0)
  expect(pinBody.updatedAt).toBeGreaterThan(before!.updatedAt)

  const staleCachedList = await request.get(listURL, { headers: { ...headers, 'If-None-Match': firstETag } })
  expect(staleCachedList.ok(), `pin should invalidate list ETag: ${staleCachedList.status()} ${await staleCachedList.text()}`).toBeTruthy()
  expect(staleCachedList.headers()['etag']).not.toBe(firstETag)

  const afterPin = await getJobSummaryFromList(request, agent.agentId, job.jobId, headers)
  expect(afterPin.pinnedAt).toBe(pinBody.pinnedAt)
  expect(afterPin.updatedAt).toBe(pinBody.updatedAt)

  await waitForTimestampTick()
  const unpinRes = await request.put(`/api/v1/job/${job.jobId}/pin`, { headers, data: { pinned: false } })
  expect(unpinRes.ok(), `unpin failed: ${unpinRes.status()} ${await unpinRes.text()}`).toBeTruthy()
  const unpinBody = await unpinRes.json() as { pinned: boolean; pinnedAt: number; updatedAt: number }
  expect(unpinBody.pinned).toBe(false)
  expect(unpinBody.pinnedAt).toBe(0)
  expect(unpinBody.updatedAt).toBeGreaterThan(afterPin.updatedAt)

  const afterUnpin = await getJobSummaryFromList(request, agent.agentId, job.jobId, headers)
  expect(afterUnpin.pinnedAt || 0).toBe(0)
  expect(afterUnpin.updatedAt).toBe(unpinBody.updatedAt)
})

test('home job history uses pin response UpdatedAt when a job is unpinned', async ({ page, request }) => {
  const { localMemory } = await getE2ERunInfo()
  const workdir = path.join(localMemory, `e2e-pin-ui-${Date.now()}`)
  await fs.mkdir(workdir, { recursive: true })
  const agent = await createAgent(request, 'E2E Pin UI Agent', workdir)
  const older = await createInteractiveJob(request, agent.agentId, 'E2E Pin UI Older')
  await waitForTimestampTick()
  const newer = await createInteractiveJob(request, agent.agentId, 'E2E Pin UI Newer')

  const allowedJobIds = new Set([older.jobId, newer.jobId])
  await page.route('**/api/v1/job/list**', async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({
        status: response.status(),
        headers: response.headers(),
        body: await response.text(),
      })
      return
    }
    const data = await response.json()
    await route.fulfill({
      status: response.status(),
      contentType: 'application/json',
      body: JSON.stringify({
        ...data,
        jobs: (data.jobs as E2EJobSummary[]).filter((j) => allowedJobIds.has(j.id)),
        nextCursor: '',
        hasMore: false,
        dailyStats: {},
      }),
    })
  })

  await openAppWithAuth(page)
  await showNewConversation(page)
  await page.getByTestId('task-list-button').click()
  await expect(page.getByTestId('home-job-history')).toBeVisible()

  const rowIds = async () => await page.locator('[data-testid="home-job-history-row"]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-job-id')).filter(Boolean),
  )
  await expect.poll(rowIds).toEqual([newer.jobId, older.jobId])

  const olderRow = page.locator(`[data-testid="home-job-history-row"][data-job-id="${older.jobId}"]`)
  await olderRow.getByTestId('home-job-history-row-pin').click()
  await expect(olderRow).toHaveAttribute('data-pinned', 'true')
  await expect.poll(rowIds).toEqual([older.jobId, newer.jobId])

  await waitForTimestampTick()
  await olderRow.getByTestId('home-job-history-row-pin').click()
  await expect(olderRow).toHaveAttribute('data-pinned', 'false')
  await expect.poll(rowIds).toEqual([older.jobId, newer.jobId])

  const afterUnpin = await getJobSummaryFromList(request, agent.agentId, older.jobId, older.headers)
  const untouchedNewer = await getJobSummaryFromList(request, agent.agentId, newer.jobId, newer.headers)
  expect(afterUnpin.updatedAt).toBeGreaterThan(untouchedNewer.updatedAt)
})

test('home job history delete requires confirmation and persists removal', async ({ page, request }) => {
  const headers = e2eAuthHeaders()
  const keep = await createInteractiveJob(request, 'agent-1', 'E2E Delete Keep')
  const remove = await createInteractiveJob(request, 'agent-1', 'E2E Delete Target')

  await openAppWithAuth(page, '/?agentId=agent-1')
  await showNewConversation(page)
  await page.getByTestId('task-list-button').click()
  await expect(page.getByTestId('home-job-history')).toBeVisible()

  const deleteItem = page.locator(`[data-testid="home-job-history-row"][data-job-id="${remove.jobId}"]`)
  const confirmation = page.getByRole('dialog', { name: 'Delete Job' })
  await expect(deleteItem).toBeVisible()
  await deleteItem.getByTestId('home-job-history-row-delete').click()
  await expect(confirmation).toBeVisible()
  await expect(confirmation).toContainText('E2E Delete Target')

  // Cancel leaves it in place.
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmation).toHaveCount(0)
  await expect(deleteItem).toBeVisible()

  // Confirm removes it from the list and the backend.
  await deleteItem.getByTestId('home-job-history-row-delete').click()
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(deleteItem).toHaveCount(0)
  await expect(page.locator(`[data-testid="home-job-history-row"][data-job-id="${keep.jobId}"]`)).toBeVisible()

  const listRes = await request.get('/api/v1/job/list?agentId=agent-1&limit=10', { headers })
  expect(listRes.ok()).toBeTruthy()
  const list = await listRes.json()
  expect(list.jobs.find((j: { id: string }) => j.id === remove.jobId)).toBeUndefined()

  const { localMemory } = await getE2ERunInfo()
  await expect.poll(async () => {
    return await pathExists(path.join(localMemory, 'sophia', 'data', 'jobs', remove.jobId))
  }).toBe(false)
})

test('streams a real assistant reply through the chat UI', async ({ page }) => {
  await openAppWithAuth(page, '/?agentId=agent-1')

  await showNewConversation(page)
  const input = page.getByRole('textbox', { name: /ask anything/i })
  await input.fill('Reply with a short greeting.')
  await page.keyboard.press('Enter')

  // A new job is created and the chat view opens. We assert structural signals
  // only — the live model's wording is non-deterministic.
  await expect(page.getByTestId('job-chat')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="message-item"][data-message-role="user"]').first())
    .toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="message-item"][data-message-role="assistant"]').first())
    .toBeVisible({ timeout: 120_000 })

  // The run reaches a non-running state (idle) once the model finishes.
  await expect(page.getByTestId('chat-send-button')).toBeVisible({ timeout: 120_000 })
})

const scheduleHeaders = e2eAuthHeaders()

function validShellGraphConfig(marker: string, agentId: string, workdir: string): E2EGraphConfig {
  return {
    nodes: [
      { id: 'start', type: 'start', title: 'Start', layout: { x: 80, y: 160 } },
      { id: 'shell', type: 'shell', title: 'Echo', config: { script: `echo ${marker}` }, layout: { x: 320, y: 160 } },
      { id: 'end', type: 'end', title: 'End', layout: { x: 560, y: 160 } },
    ],
    edges: [
      { id: 'edge-start-shell', sourceNodeId: 'start', targetNodeId: 'shell' },
      { id: 'edge-shell-end', sourceNodeId: 'shell', targetNodeId: 'end' },
    ],
    variables: {},
    disabledVars: [],
    runConfig: { concurrencyLimit: 1 },
    agentId,
    workdir,
  }
}

async function waitForScheduleStatus(request: APIRequestContext, scheduleId: string, expected: string) {
  return await expect.poll(async () => {
    const res = await request.get(`/api/v1/schedule/${scheduleId}`, { headers: scheduleHeaders })
    expect(res.ok(), `schedule get failed: ${res.status()} ${await res.text()}`).toBeTruthy()
    const schedule = await res.json()
    return schedule.lastStatus as string
  }, { timeout: 30_000 }).toBe(expected)
}

async function waitForTimerJob(request: APIRequestContext, scheduleId: string, executionId: string) {
  let jobId = ''
  await expect.poll(async () => {
    const result = await request.get('/api/v1/schedule/executions', {
      headers: scheduleHeaders, params: { scheduleId, executionId },
    })
    expect(result.ok(), await result.text()).toBeTruthy()
    jobId = (await result.json()).executions[0]?.jobId || ''
    return jobId
  }).toMatch(/^job-/)
  return jobId
}

test('scheduled graph workflow triggers, releases concurrency, and records missing workflow failures', async ({ request }) => {
  const { localMemory } = await getE2ERunInfo()
  const workdir = path.join(localMemory, `e2e-graph-schedule-${Date.now()}`)
  await fs.mkdir(workdir, { recursive: true })
  const agent = await createAgent(request, 'E2E Graph Schedule Agent', workdir)
  const marker = `graph-schedule-${Date.now()}`
  const workflowNamePrefix = `E2E Graph Schedule Workflow ${Date.now()}`

  const createWorkflowRes = await request.post('/api/v1/graph/workflow', {
    headers: scheduleHeaders,
    data: {
      name: `${workflowNamePrefix} A`,
      agentId: agent.agentId,
      config: validShellGraphConfig(marker, agent.agentId, workdir),
    },
  })
  expect(createWorkflowRes.ok(), `graph workflow create failed: ${createWorkflowRes.status()} ${await createWorkflowRes.text()}`).toBeTruthy()
  const workflow = (await createWorkflowRes.json()).workflow as { id: string; updatedAt: string }

  const createScheduleRes = await request.post('/api/v1/schedule/create', {
    headers: scheduleHeaders,
    data: {
      name: `E2E Graph Schedule ${Date.now()}`,
      cronExpr: '0 0 1 1 *',
      graphWorkflowId: workflow.id,
      agentId: agent.agentId,
      enabled: false,
      maxConcurrent: 1,
    },
  })
  expect(createScheduleRes.ok(), `schedule create failed: ${createScheduleRes.status()} ${await createScheduleRes.text()}`).toBeTruthy()
  const createdSchedule = (await createScheduleRes.json()).schedule as { id: string; graphWorkflowId: string }
  expect(createdSchedule.graphWorkflowId).toBe(workflow.id)
  const scheduleId = createdSchedule.id

  const firstRunRes = await request.post(`/api/v1/schedule/${scheduleId}/run`, { headers: scheduleHeaders, data: { clientRequestId: 'first' } })
  expect(firstRunRes.ok(), `first schedule run failed: ${firstRunRes.status()} ${await firstRunRes.text()}`).toBeTruthy()
  const firstJobID = await waitForTimerJob(request, scheduleId, (await firstRunRes.json()).id)
  expect(firstJobID).toMatch(/^job-/)

  await waitForJobStatus(request, firstJobID, scheduleHeaders, 'completed')
  await waitForScheduleStatus(request, scheduleId, 'completed')

  const firstJob = await getJobSnapshot(request, firstJobID, scheduleHeaders)
  expect(firstJob.mode).toBe('graph')
  expect(firstJob.scheduleId).toBe(scheduleId)
  expect(firstJob.graphRunId).toMatch(/^grun-/)

  const afterFirstRes = await request.get(`/api/v1/schedule/${scheduleId}`, { headers: scheduleHeaders })
  const afterFirst = await afterFirstRes.json()
  expect(afterFirst.lastRunJobID).toBe(firstJobID)
  expect(afterFirst.lastTriggerError || '').toBe('')
  expect(afterFirst.runCount).toBeGreaterThanOrEqual(1)

  const secondRunRes = await request.post(`/api/v1/schedule/${scheduleId}/run`, { headers: scheduleHeaders, data: { clientRequestId: 'second' } })
  expect(secondRunRes.ok(), `second schedule run should prove concurrency was released: ${secondRunRes.status()} ${await secondRunRes.text()}`).toBeTruthy()
  const secondExecutionID = (await secondRunRes.json()).id
  const secondJobID = await waitForTimerJob(request, scheduleId, secondExecutionID)
  await waitForJobStatus(request, secondJobID, scheduleHeaders, 'completed')
  await waitForScheduleStatus(request, scheduleId, 'completed')
  const afterSecondRes = await request.get(`/api/v1/schedule/${scheduleId}`, { headers: scheduleHeaders })
  expect(afterSecondRes.ok(), `schedule get failed: ${afterSecondRes.status()} ${await afterSecondRes.text()}`).toBeTruthy()
  const afterSecond = await afterSecondRes.json()

  const secondJob = await getJobSnapshot(request, secondJobID, scheduleHeaders)
  expect(secondJob.mode).toBe('graph')
  expect(secondJob.graphRunId).toMatch(/^grun-/)
  expect(secondJob.graphRunId).not.toBe(firstJob.graphRunId)

  const deleteWorkflowRes = await request.delete(`/api/v1/graph/workflow/${workflow.id}`, {
    headers: scheduleHeaders,
    data: { updatedAt: workflow.updatedAt },
  })
  expect(deleteWorkflowRes.ok(), `workflow delete failed: ${deleteWorkflowRes.status()} ${await deleteWorkflowRes.text()}`).toBeTruthy()

  const failedRunRes = await request.post(`/api/v1/schedule/${scheduleId}/run`, { headers: scheduleHeaders, data: { clientRequestId: 'fail' } })
  expect(failedRunRes.ok()).toBeTruthy()
  const failedRecord = await failedRunRes.json()
  expect(failedRecord.status).toBe('failed')
  expect(failedRecord.error).toContain(workflow.id)

  const failedScheduleRes = await request.get(`/api/v1/schedule/${scheduleId}`, { headers: scheduleHeaders })
  expect(failedScheduleRes.ok(), `schedule get failed: ${failedScheduleRes.status()} ${await failedScheduleRes.text()}`).toBeTruthy()
  const failedSchedule = await failedScheduleRes.json()
  expect(failedSchedule.lastStatus).toBe('failed')
  expect(failedSchedule.lastRunJobID).toBeUndefined()
  expect(failedSchedule.latestJob).toEqual({ jobId: secondJobID, executionId: secondExecutionID, agentId: agent.agentId })
  expect(failedSchedule.lastTriggerError).toContain(workflow.id)
  expect(failedSchedule.lastTriggerError).toContain('workflow')
  expect(failedSchedule.runCount).toBe(afterSecond.runCount + 1)

  const retryFailureRes = await request.post(`/api/v1/schedule/${scheduleId}/run`, { headers: scheduleHeaders, data: { clientRequestId: 'another-failure' } })
  expect(retryFailureRes.ok()).toBeTruthy()
  expect((await retryFailureRes.json()).error).toContain(workflow.id)

  const replacementWorkflowRes = await request.post('/api/v1/graph/workflow', {
    headers: scheduleHeaders,
    data: {
      name: `${workflowNamePrefix} B`,
      agentId: agent.agentId,
      config: validShellGraphConfig(`${marker}-replacement`, agent.agentId, workdir),
    },
  })
  expect(replacementWorkflowRes.ok(), `replacement graph workflow create failed: ${replacementWorkflowRes.status()} ${await replacementWorkflowRes.text()}`).toBeTruthy()
  const replacementWorkflow = (await replacementWorkflowRes.json()).workflow as { id: string }

  const updateScheduleRes = await request.put(`/api/v1/schedule/${scheduleId}`, {
    headers: scheduleHeaders,
    data: {
      graphWorkflowId: replacementWorkflow.id,
    },
  })
  expect(updateScheduleRes.ok(), `schedule update failed: ${updateScheduleRes.status()} ${await updateScheduleRes.text()}`).toBeTruthy()

  const recoveryRunRes = await request.post(`/api/v1/schedule/${scheduleId}/run`, { headers: scheduleHeaders, data: { clientRequestId: 'recovery' } })
  expect(recoveryRunRes.ok(), `schedule run after replacing workflow failed: ${recoveryRunRes.status()} ${await recoveryRunRes.text()}`).toBeTruthy()
  const recoveryJobID = await waitForTimerJob(request, scheduleId, (await recoveryRunRes.json()).id)
  await waitForJobStatus(request, recoveryJobID, scheduleHeaders, 'completed')
  await waitForScheduleStatus(request, scheduleId, 'completed')

  const recoveredScheduleRes = await request.get(`/api/v1/schedule/${scheduleId}`, { headers: scheduleHeaders })
  expect(recoveredScheduleRes.ok(), `schedule get failed: ${recoveredScheduleRes.status()} ${await recoveredScheduleRes.text()}`).toBeTruthy()
  const recoveredSchedule = await recoveredScheduleRes.json()
  expect(recoveredSchedule.lastRunJobID).toBe(recoveryJobID)
  expect(recoveredSchedule.lastTriggerError || '').toBe('')
  expect(recoveredSchedule.graphWorkflowId).toBe(replacementWorkflow.id)
})
