import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SSEClient } from './sse-client'

const SSE_URL = '/api/v1/job/job-1/events'

function mockErrorResponse(status: number, body: string | object) {
  const isText = typeof body === 'string'
  return vi.mocked(fetch).mockResolvedValue(new Response(isText ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': isText ? 'text/plain' : 'application/json' },
  }))
}

describe('SSEClient fault handling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    {
      status: 401,
      format: 'msg',
      body: { msg: 'session expired', error: 'fallback error' },
      detail: 'session expired',
    },
    { status: 403, format: 'error', body: { error: 'access denied' }, detail: 'access denied' },
    { status: 401, format: 'message', body: { message: 'sign-in required' }, detail: 'sign-in required' },
    { status: 403, format: 'plain text', body: 'forbidden', detail: 'forbidden' },
  ])('reports HTTP $status ($format) once and stops reconnecting', async ({ status, body, detail }) => {
    const fetchMock = mockErrorResponse(status, body)
    const onError = vi.fn()
    const onDisconnect = vi.fn()
    const client = new SSEClient()

    await client.connectUntilReady({ url: SSE_URL, onEvent: vi.fn(), onError, onDisconnect })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(new Error(`SSE auth rejected: HTTP ${status}: ${detail}`))
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      format: 'JSON',
      body: { error: 'event buffer no longer contains seq=5; reload snapshot' },
      detail: 'event buffer no longer contains seq=5; reload snapshot',
    },
    { format: 'plain text', body: 'resume window expired', detail: 'resume window expired' },
  ])('reports an expired resume point once with the $format response detail', async ({ body, detail }) => {
    const fetchMock = mockErrorResponse(410, body)
    const onResumePointGone = vi.fn()
    const onError = vi.fn()
    const client = new SSEClient()

    await client.connectUntilReady({
      url: SSE_URL,
      onEvent: vi.fn(),
      onError,
      onResumePointGone,
      initialLastEventId: '5',
    })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(onResumePointGone).toHaveBeenCalledTimes(1)
    expect(onResumePointGone).toHaveBeenCalledWith(`HTTP 410: ${detail}`)
    expect(onError).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
