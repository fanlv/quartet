import { expect, showNewConversation, test, type Page } from '../fixtures/test'
import { e2eFrontendURL } from '../fixtures/e2e-environment'

// Verifies that all AI Provider icon rendering paths display correctly after the
// icon proxy cache feature. Icons served from /api/v1/icon?url=... must render
// as <img> elements (not raw text), and emoji icons must still render as text.

async function openAppWithAuth(page: import('@playwright/test').Page) {
  await page.addInitScript(() => {
    localStorage.setItem('quartet-language', 'en')
  })
  await page.goto('/')
  await expect(page.getByTestId('auth-gate')).toHaveCount(0)
  await showNewConversation(page)
  await expect(page.getByRole('textbox', { name: /ask anything/i })).toBeVisible()
}

async function stubProxiedIcons(page: Page) {
  await page.route('**/api/v1/icon?url=*', (route) => route.fulfill({
    status: 200,
    contentType: 'image/svg+xml',
    headers: { 'Cache-Control': 'private, max-age=86400' },
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>',
  }))
}

test.describe('AI Provider icon rendering', () => {
  test('AI Provider selector shows icons as images, not raw text', async ({ page }) => {
    await stubProxiedIcons(page)
    await openAppWithAuth(page)

    // AI Provider discovery is asynchronous. Wait for the loading/empty placeholder
    // to become an interactive selector before clicking it.
    const selector = page.locator('.chat-model-selector .model-tag:not(.disabled)').first()
    await expect(selector).toBeVisible({ timeout: 15_000 })
    await selector.click()
    await expect(page.locator('.model-dropdown')).toBeVisible()

    // Every dropdown item with an icon should render either an <img> or an emoji <span>
    const items = page.locator('.model-dropdown-item')
    const count = await items.count()
    expect(count).toBeGreaterThan(0)

    for (let i = 0; i < count; i++) {
      const item = items.nth(i)
      const img = item.locator('img.model-dropdown-icon')
      const emoji = item.locator('span.model-dropdown-emoji')
      const placeholder = item.locator('.model-dropdown-icon-placeholder')

      // Each item must have exactly one of: img, emoji span, or placeholder
      const imgCount = await img.count()
      const emojiCount = await emoji.count()
      const placeholderCount = await placeholder.count()
      expect(imgCount + emojiCount + placeholderCount,
        `item ${i} must have an icon (img, emoji, or placeholder)`).toBeGreaterThanOrEqual(1)

      // If it has an img, verify it loaded successfully (not broken)
      if (imgCount > 0) {
        const src = await img.getAttribute('src')
        expect(src).toBeTruthy()
        // The src may be a proxy URL, a direct URL, or an inlined image.
        // Built-in AI Providers whose upstream only publishes SVG use data images
        // so clients that cannot decode SVG still receive a usable icon.
        expect(
          src!.startsWith('/api/v1/icon') || src!.startsWith('http') || src!.startsWith('data:image/'),
          `img src should be a proxy, http, or data image URL, got: ${src}`
        ).toBeTruthy()

        // Wait for the image to load (proxy may need time for the first fetch)
        await expect.poll(async () => {
          return await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)
        }, { timeout: 10_000, message: `icon image for item ${i} should load (src=${src})` }).toBeTruthy()
      }

      // If it has an emoji span, verify it's not a URL being rendered as text
      if (emojiCount > 0) {
        const text = await emoji.textContent()
        expect(text).toBeTruthy()
        expect(
          !text!.startsWith('http') && !text!.startsWith('/api/'),
          `emoji span should not contain a URL, got: ${text}`
        ).toBeTruthy()
      }
    }
  })

  test('selected AI Provider tag shows icon correctly', async ({ page }) => {
    await stubProxiedIcons(page)
    await openAppWithAuth(page)

    // The model-tag (selected AI Provider display) should render icon properly
    const tag = page.locator('.chat-model-selector .model-tag').first()
    await expect(tag).toBeVisible()

    const tagImg = tag.locator('img.model-tag-icon')
    const tagEmoji = tag.locator('span.model-tag-emoji')

    const hasImg = await tagImg.count() > 0
    const hasEmoji = await tagEmoji.count() > 0

    if (hasImg) {
      const src = await tagImg.getAttribute('src')
      expect(src).toBeTruthy()
      expect(
        src!.startsWith('/api/v1/icon') || src!.startsWith('http') || src!.startsWith('data:image/'),
        `tag img src should be a proxy, http, or data image URL, got: ${src}`
      ).toBeTruthy()

      await expect.poll(async () => {
        return await tagImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)
      }, { timeout: 10_000, message: `selected AI Provider tag icon should load (src=${src})` }).toBeTruthy()
    }

    if (hasEmoji) {
      const text = await tagEmoji.textContent()
      expect(
        !text!.startsWith('http') && !text!.startsWith('/api/'),
        `tag emoji should not be a URL: ${text}`
      ).toBeTruthy()
    }
  })

  test('icon proxy endpoint returns image content-type', async ({ request }) => {
    // Use the isolated frontend as a deterministic local image upstream. The
    // proxy behavior stays covered without depending on public network access.
    const upstream = `${e2eFrontendURL}/e2e/fixtures/icon-upstream.svg`
    const iconRes = await request.get(`/api/v1/icon?url=${encodeURIComponent(upstream)}`)

    // Should return successfully with an image content type
    expect(iconRes.ok(), `icon proxy returned ${iconRes.status()} for ${upstream}`).toBeTruthy()
    const contentType = iconRes.headers()['content-type'] || ''
    expect(
      contentType.startsWith('image/'),
      `icon proxy should return image content-type, got: ${contentType}`
    ).toBeTruthy()

    // Should have cache headers
    const cacheControl = iconRes.headers()['cache-control'] || ''
    expect(cacheControl).toContain('max-age=')
  })
})
