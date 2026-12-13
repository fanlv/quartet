import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { useCallback, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageList } from './MessageList'
import { MessageRoleEnum, MessageStatusEnum, type Message } from '../types'

const PAGE_SIZE = 80

function record(index: number): Message {
  return {
    id: `rec-${index}`,
    role: index % 2 === 0 ? MessageRoleEnum.USER : MessageRoleEnum.ASSISTANT,
    content: `record ${index}`,
    createdAt: 1_000 + index,
    status: MessageStatusEnum.Finished,
  } as Message
}

/**
 * Owns the message list the way JobChat does: `onNeedEarlier` prepends one more
 * page and reports how many records it added.
 *
 * `newestPageSize` is deliberately larger than the render window. That is the
 * real shape of a newest page because it can include a tool block or expand
 * into more display records. This is what
 * leaves records loaded but not yet rendered above the window.
 */
function PagedTranscript({
  newestPageSize,
  totalRecords,
}: {
  newestPageSize: number
  totalRecords: number
}) {
  const [oldestLoaded, setOldestLoaded] = useState(totalRecords - newestPageSize)
  const [messages, setMessages] = useState<Message[]>(
    () => Array.from({ length: newestPageSize }, (_, i) => record(totalRecords - newestPageSize + i)),
  )

  const onNeedEarlier = useCallback(async () => {
    const nextOldest = Math.max(0, oldestLoaded - PAGE_SIZE)
    const added = oldestLoaded - nextOldest
    setOldestLoaded(nextOldest)
    setMessages((prev) => [
      ...Array.from({ length: added }, (_, i) => record(nextOldest + i)),
      ...prev,
    ])
    return added
  }, [oldestLoaded])

  return (
    <MessageList
      messages={messages}
      isLoading={false}
      scrollContextKey="job-1"
      hasMoreEarlier={oldestLoaded > 0}
      onNeedEarlier={onNeedEarlier}
    />
  )
}

function renderedIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-message-id]'))
    .map((node) => (node as HTMLElement).dataset.messageId ?? '')
}

describe('MessageList backwards pagination window', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return Math.max(400, this.querySelectorAll('[data-message-id]').length * 40)
    })
  })

  it('keeps the newest page on screen until the user views earlier messages', async () => {
    const { container } = render(<PagedTranscript newestPageSize={PAGE_SIZE} totalRecords={400} />)
    expect(renderedIds(container)).toHaveLength(PAGE_SIZE)

    fireEvent.click(screen.getByRole('button', { name: 'View earlier messages' }))
    await waitFor(() => {
      expect(renderedIds(container)).toHaveLength(PAGE_SIZE * 2)
    })
    expect(renderedIds(container)[0]).toBe('rec-240')
  })

  it('never leaves a prepended page parked above the render window', async () => {
    // 83 records in the newest page vs a window of 80: three records start out
    // loaded but not rendered, which is the branch that used to prepend the next
    // page WITHOUT widening the window. Everything that page carried - including
    // the top of the transcript the user was reading - silently un-rendered.
    const { container } = render(<PagedTranscript newestPageSize={83} totalRecords={163} />)

    fireEvent.click(screen.getByRole('button', { name: 'View earlier messages' }))
    await waitFor(() => {
      expect(renderedIds(container)).toHaveLength(163)
    })
    expect(renderedIds(container)[0]).toBe('rec-0')
    expect(container.querySelector('[data-testid="message-history-loader"]')).toBeNull()
  })
})
