import { render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { describe, expect, it, vi } from 'vitest'
import { JobChat } from './JobChat'

const jobID = 'job-1'
const jobPath = `/api/v1/job/${jobID}`
const agentListPath = '/api/v1/agent/list'
const eventsPath = `${jobPath}/events`

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('JobChat initial message dispatch failure', () => {
  it.each([
    {
      scenario: 'the Agent list request fails',
      path: agentListPath,
      respond: () => { throw new Error('agent list boom') },
      banner: 'agent-list-error',
      message: 'agent list boom',
    },
    {
      scenario: 'the Agent list is empty',
      path: agentListPath,
      respond: () => jsonResponse({ code: 0, agent_list: [], job_enable: true }),
      banner: 'agent-list-error',
      message: 'No agents are available, so the first message was not sent.',
    },
    {
      scenario: 'the event stream fails to connect',
      path: eventsPath,
      respond: () => { throw new Error('event stream boom') },
      banner: 'job-error-banner',
      message: 'event stream boom',
    },
  ])('surfaces the error and re-enables the composer when $scenario', async ({ path, respond, banner, message }) => {
    const postMessage = vi.fn(() => jsonResponse({ code: 0 }))
    const routes: Record<string, () => Response> = {
      [agentListPath]: () => jsonResponse({
        code: 0,
        agent_list: [{ type: 'codex', model_id: 'default', display_name: 'Codex', icon_url: '' }],
        job_enable: true,
      }),
      [jobPath]: () => jsonResponse({ id: jobID, title: 'Test job', status: 'completed', sessionIds: [] }),
      [eventsPath]: () => new Response(new ReadableStream<Uint8Array>(), {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
      [`${jobPath}/message`]: postMessage,
      [`${jobPath}/viewer-state`]: () => jsonResponse({ code: 0, applied: true }),
      [`${jobPath}/message-queue`]: () => jsonResponse({
        code: 0,
        queue: { jobId: jobID, version: 0, paused: false, willContinue: false, items: [] },
      }),
      '/api/v1/workspace/list': () => jsonResponse({ workspaces: [] }),
      '/api/v1/config/settings/get': () => jsonResponse({ code: 0, settings: {} }),
      '/api/v1/job/list': () => jsonResponse({ jobs: [], hasMore: false }),
      [path]: respond,
    }
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost')
      const handler = routes[url.pathname]
      if (!handler) throw new Error(`unexpected fetch: ${url}`)
      return handler()
    })

    render(<JobChat existingJobId={jobID} initialMessage="hello from home" />)

    expect(await screen.findByTestId(banner, undefined, { timeout: 3000 })).toHaveTextContent(message)
    await waitFor(() => {
      expect(screen.getByTestId('message-list')).toHaveAttribute('data-loading', 'false')
      expect(screen.getByTestId('chat-input')).not.toBeDisabled()
    })
    expect(postMessage).not.toHaveBeenCalled()
  })
})
