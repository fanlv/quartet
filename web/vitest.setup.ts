import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'
import i18n from './src/i18n'
import { setAuthPrincipal } from './src/auth'

const DEFAULT_TEST_LANGUAGE = 'en'

// jsdom exposes dialog.open, but does not implement the modal methods.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
}

function unexpectedFetch(input: RequestInfo | URL): Promise<Response> {
  const target = input instanceof Request ? input.url : String(input)
  return Promise.reject(new Error(`Unexpected fetch in test: ${target}`))
}

beforeEach(async () => {
  // Component tests render feature pages directly instead of mounting the
  // production AuthGate. Give those pages the same administrator principal
  // they would receive after a successful test login; authorization-specific
  // tests can replace it explicitly.
  setAuthPrincipal({
    user: {
      id: 'test-admin',
      username: 'admin',
      displayName: 'Admin',
      roleIds: ['admin'],
      status: 'active',
      mustChangePassword: false,
      version: 1,
      createdAt: '',
      updatedAt: '',
    },
    permissions: [
      'workspace.read', 'workspace.write', 'job.read', 'job.execute', 'job.manage', 'job.share',
      'workflow.read', 'workflow.write', 'workflow.execute', 'schedule.read', 'schedule.write', 'schedule.execute',
      'file.read', 'file.write', 'file.share', 'ai-provider.read', 'ai-provider.manage', 'config.read', 'config.write',
      'im.read', 'im.manage', 'im.send', 'stats.read', 'logs.read', 'logs.manage', 'logs.report',
      'skills.read', 'skills.manage', 'system.manage', 'users.read', 'users.manage', 'roles.read', 'roles.manage',
    ],
    csrfToken: 'test-csrf-token',
  })
  vi.stubGlobal('fetch', vi.fn(unexpectedFetch))
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
  vi.stubGlobal('scrollTo', vi.fn())

  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('quartet-language', DEFAULT_TEST_LANGUAGE)
  await i18n.changeLanguage(DEFAULT_TEST_LANGUAGE)
  document.documentElement.lang = DEFAULT_TEST_LANGUAGE
})

afterEach(() => {
  cleanup()
  setAuthPrincipal(null)
  vi.clearAllTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})
