import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { devices, type Locator } from '@playwright/test'
import type { AgentSummary } from '../../src/types/agent'
import { expect, test, type APIRequestContext, type Page } from '../fixtures/test'
import { e2eAIProviderType, e2eFrontendURL, installE2EAuthCookie } from '../fixtures/e2e-environment'
import { graphFixtureProvider, withGraphPrompt } from '../fixtures/graph'

const terminalAPI = '/api/v1/terminal'
const openTerminal = /^(Open terminal|打开终端)$/
const terminalTitle = /^(Terminal|终端)$/
const closeTerminal = /^(Close|关闭)$/

// These tests share the administrator's terminal limit in the isolated backend.
test.describe.configure({ mode: 'default' })

async function agent(request: APIRequestContext, defaultAIProvider?: string) {
  const runDir = process.env.QUARTET_E2E_RUN_DIR
  if (!runDir) throw new Error('The isolated E2E backend is required')
  const workdir = await fs.realpath(await fs.mkdtemp(path.join(runDir, 'terminal-agent-')))
  const response = await request.post('/api/v1/agent/create', {
    data: { title: path.basename(workdir), workdir, defaultAIProvider },
  })
  expect(response.status(), await response.text()).toBe(200)
  const { id } = await response.json()
  return { agentId: id as string, workdir }
}

async function createJob(request: APIRequestContext, agentId: string, workdir: string) {
  const response = await request.post('/api/v1/job/create', {
    data: { agentId, workdir, aiProviderType: e2eAIProviderType },
  })
  expect(response.status(), await response.text()).toBe(200)
  return (await response.json()).jobId as string
}

async function readyTerminal(page: Page) {
  const dialog = page.getByRole('dialog', { name: terminalTitle })
  await expect(dialog.locator('.terminal-status')).toHaveAttribute('data-phase', 'ready', { timeout: 15_000 })
  return dialog
}

async function command(page: Page, dialog: Locator, value: string) {
  await dialog.locator('.xterm-helper-textarea').focus()
  await page.keyboard.insertText(value)
  await page.keyboard.press('Enter')
}

function processRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

test('Terminal runs in the Job directory, resizes, interrupts and releases its processes', async ({ page, request }) => {
  test.skip(process.platform === 'win32', 'This case exercises POSIX signals and stty.')
  const owner = await agent(request)
  const workdir = path.join(owner.workdir, 'task directory')
  await fs.mkdir(workdir)
  const jobId = await createJob(request, owner.agentId, workdir)
  await page.setViewportSize({ width: 1440, height: 980 })
  await page.goto('/?' + new URLSearchParams({ jobId, agentId: owner.agentId }))
  await page.getByRole('button', { name: openTerminal }).click()
  const dialog = await readyTerminal(page)
  await expect(dialog.locator('.terminal-location code')).toHaveText(workdir)
  const output = dialog.locator('.xterm-rows')
  const grid = dialog.locator('.terminal-grid')
  const initialGrid = await grid.textContent()
  await command(page, dialog, 'pwd -P; printf "\\033[32m%s_%s\\033[0m\\n" COLOR OK')
  await expect(output).toContainText(workdir)
  await expect(output).toContainText('COLOR_OK')

  await page.setViewportSize({ width: 920, height: 650 })
  await expect(grid).not.toHaveText(initialGrid ?? '')
  const [columns, rows] = (await grid.textContent() ?? '').match(/\d+/g) ?? []
  expect(columns).toBeTruthy()
  expect(rows).toBeTruthy()
  await command(page, dialog, 'stty size')
  await expect(output).toContainText(rows + ' ' + columns)

  await command(page, dialog, "sh -c 'echo $$ > interrupt.pid; exec sleep 60'")
  const interruptFile = path.join(workdir, 'interrupt.pid')
  await expect.poll(async () => (await fs.readFile(interruptFile, 'utf8').catch(() => '')).trim()).toMatch(/^[1-9]\d*$/)
  const interruptedPID = Number((await fs.readFile(interruptFile, 'utf8')).trim())
  await dialog.getByRole('button', { name: /Ctrl\+C/ }).click()
  await expect.poll(() => processRunning(interruptedPID)).toBe(false)
  await command(page, dialog, 'printf "%s_%s\\n" INTERRUPT OK')
  await expect(output).toContainText('INTERRUPT_OK')

  await command(page, dialog, 'exit 7')
  await expect(dialog.locator('.terminal-status')).toContainText('7')
  await dialog.getByRole('button', { name: /New terminal session|新建终端会话/ }).click()
  await readyTerminal(page)
  await command(page, dialog, "echo $$ > shell.pid; sh -c 'echo $$ > foreground.pid; exec sleep 60'")

  const pidFiles = ['shell.pid', 'foreground.pid'].map((name) => path.join(workdir, name))
  const readPIDs = async () => Promise.all(
    pidFiles.map(async (file) => Number((await fs.readFile(file, 'utf8').catch(() => '')).trim())),
  )
  await expect.poll(async () => (await readPIDs()).every((pid) => pid > 0 && processRunning(pid))).toBe(true)
  const pids = await readPIDs()
  await dialog.getByRole('button', { name: closeTerminal }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => pids.filter(processRunning)).toEqual([])
})

test('Home terminal follows the selected Agent', async ({ page, request }) => {
  const owner = await agent(request)
  const response = await request.get('/api/v1/agent/list')
  expect(response.ok(), await response.text()).toBe(true)
  const { agents } = await response.json() as { agents: AgentSummary[] }
  const main = agents.find(agent => agent.isMain)
  if (!main) throw new Error('The isolated backend has no main Agent')

  await page.goto('/')
  const home = page.getByTestId('group-chat-home')
  const header = home.getByTestId('home-header')
  const terminalButton = header.getByRole('button', { name: openTerminal })
  await terminalButton.click()
  const dialog = await readyTerminal(page)
  await expect(dialog.locator('.terminal-location code')).toHaveText(await fs.realpath(main.workdir))
  await dialog.getByRole('button', { name: closeTerminal }).click()

  await header.getByRole('button', { name: main.title, exact: true }).click()
  const picker = home.getByRole('group', { name: /^(Select an agent|选择 Agent)$/ })
  await picker.getByRole('button', { name: path.basename(owner.workdir), exact: true }).click()
  await terminalButton.click()
  await readyTerminal(page)
  await expect(dialog.locator('.terminal-location code')).toHaveText(owner.workdir)
  await dialog.getByRole('button', { name: closeTerminal }).click()
})

test('Terminal opens directly from the mobile agent and task toolbars', async ({ browser, request }) => {
  test.skip(process.platform === 'win32', 'The command used here requires a POSIX shell.')
  const owner = await agent(request)
  const jobId = await createJob(request, owner.agentId, owner.workdir)
  const mobile = await browser.newContext({ ...devices['iPhone 15'], baseURL: e2eFrontendURL })
  try {
    const page = await mobile.newPage()
    await installE2EAuthCookie(page)
    await page.goto('/?' + new URLSearchParams({ agentId: owner.agentId }))
    await page.getByRole('button', { name: openTerminal }).tap()
    const dialog = await readyTerminal(page)
    await expect(dialog.locator('.terminal-location code')).toHaveText(owner.workdir)
    const input = dialog.locator('.xterm-helper-textarea')
    await dialog.getByRole('button', { name: /Show keyboard|打开键盘/ }).tap()
    await expect(input).toBeFocused()
    await page.keyboard.type('touch mobile-e2e-ok')
    await page.keyboard.press('Enter')
    await expect.poll(() => fs.stat(path.join(owner.workdir, 'mobile-e2e-ok')).then(() => true, () => false)).toBe(true)
    await command(page, dialog, 'stty raw -echo; touch keys-ready; dd bs=1 count=5 of=keys.bin 2>/dev/null; stty sane')
    await expect.poll(() => fs.stat(path.join(owner.workdir, 'keys-ready')).then(() => true, () => false)).toBe(true)
    await dialog.getByRole('button', { name: /Tab completion|Tab 补全/ }).tap()
    await dialog.getByRole('button', { name: /^(Escape|Esc)$/ }).tap()
    await dialog.getByRole('button', { name: /Up arrow|向上/ }).tap()
    await expect(input).toBeFocused()
    await expect.poll(async () => (await fs.readFile(path.join(owner.workdir, 'keys.bin')).catch(() => Buffer.alloc(0))).toString('hex'))
      .toMatch(/^091b1b(?:5b|4f)41$/)
    await dialog.getByRole('button', { name: closeTerminal }).tap()

    await page.goto('/?' + new URLSearchParams({ jobId, agentId: owner.agentId }))
    const header = page.getByTestId('job-chat-header')
    await expect(header.getByRole('button', { name: /^(More actions|更多操作)$/ })).toHaveCount(0)
    await header.getByRole('button', { name: openTerminal }).tap()
    await readyTerminal(page)
    await expect(dialog.locator('.terminal-location code')).toHaveText(owner.workdir)
    await dialog.getByRole('button', { name: closeTerminal }).tap()
    await expect(dialog).toHaveCount(0)
  } finally {
    await mobile.close()
  }
})

test('Terminal stays connected while its Graph task completes', async ({ page, request }) => {
  test.skip(process.platform === 'win32', 'The Graph fixture uses a POSIX shell.')
  const owner = await agent(request, await graphFixtureProvider(request))
  const marker = 'terminal-' + randomUUID().slice(0, 8)
  const response = await request.post('/api/v1/graph/run/start', {
    data: {
      config: withGraphPrompt({
        name: 'Graph terminal E2E',
        nodes: [
          { id: 'start', type: 'start' },
          {
            id: 'shell', type: 'shell', title: 'Wait for terminal',
            config: { script: 'for attempt in $(seq 1 45); do test -f ' + marker + ' && exit 0; sleep 1; done; exit 1' },
          },
          { id: 'end', type: 'end' },
        ],
        edges: [
          { id: 'first', sourceNodeId: 'start', targetNodeId: 'shell' },
          { id: 'second', sourceNodeId: 'shell', targetNodeId: 'end' },
        ],
      }, owner.agentId),
    },
  })
  expect(response.status(), await response.text()).toBe(200)
  const { run } = await response.json()
  const graphEvents = page.waitForRequest((req) => req.url().includes('/graph-run/events'))
  await page.goto('/?' + new URLSearchParams({ jobId: run.jobId, agentId: owner.agentId }))
  const progress = page.getByTestId('graph-run-progress')
  await expect(progress).toHaveAttribute('data-graph-status', 'running')
  await graphEvents
  await page.getByRole('button', { name: openTerminal }).click()
  const dialog = await readyTerminal(page)
  await command(page, dialog, 'touch ' + marker)
  await expect(progress).toHaveAttribute('data-graph-status', 'completed', { timeout: 15_000 })
  await expect(dialog.locator('.terminal-status')).toHaveAttribute('data-phase', 'ready')
})

test('Terminal checks login, CSRF and the selected working directory', async ({ request }) => {
  const owner = await agent(request)
  const data = { agentId: owner.agentId, cols: 80, rows: 24 }
  expect((await request.post(terminalAPI, { headers: { Cookie: '' }, data })).status()).toBe(401)
  expect((await request.post(terminalAPI, { headers: { 'X-CSRF-Token': '' }, data })).status()).toBe(403)
  const outside = await request.post(terminalAPI, { data: { ...data, workdir: path.dirname(owner.workdir) } })
  expect(outside.status()).toBe(400)
  expect(await outside.text()).toContain('outside agent directory')
  expect((await request.post(terminalAPI, { data: { ...data, cols: 513 } })).status()).toBe(400)
})

test('Terminal shows the working-directory error and reopens after recovery', async ({ page, request }) => {
  const owner = await agent(request)
  const workdir = path.join(owner.workdir, 'removed checkout')
  await fs.mkdir(workdir)
  const jobId = await createJob(request, owner.agentId, workdir)
  await fs.rmdir(workdir)
  await page.goto('/?' + new URLSearchParams({ jobId, agentId: owner.agentId }))
  await page.getByRole('button', { name: openTerminal }).click()
  const dialog = page.getByRole('dialog', { name: terminalTitle })
  await expect(dialog.locator('.terminal-status')).toHaveAttribute('data-phase', 'closed')
  await expect(dialog.locator('.terminal-error pre')).toContainText('HTTP 400')
  await expect(dialog.locator('.terminal-error pre')).toContainText(workdir)
  await fs.mkdir(workdir)
  await dialog.getByRole('button', { name: /New terminal session|新建终端会话/ }).click()
  await readyTerminal(page)
  await expect(dialog.locator('.terminal-location code')).toHaveText(workdir)
})
