import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test'

/**
 * Opens the home page and waits until React has hydrated it. The page is
 * prerendered, so before that a click does nothing and typed text is lost.
 */
export async function gotoHome(page: Page) {
    await page.goto('/')
    const input = page.getByPlaceholder('ENTER CODE')
    await expect(async () => {
        await input.fill('')
        await input.fill('X')
        await expect(page.getByRole('button', { name: 'Join' })).toBeEnabled({ timeout: 500 })
    }).toPass({ timeout: 20_000 })
    await input.fill('')
}

/**
 * `n` members in one session, each in its own browser context (downloads
 * instead of a save picker), all connected to each other. Page 0 created it.
 * Close the contexts when done.
 */
export async function openSession(browser: Browser, n: number): Promise<{ contexts: BrowserContext[]; pages: Page[] }> {
    const contexts: BrowserContext[] = []
    const pages: Page[] = []
    for (let i = 0; i < n; i++) {
        const ctx = await browser.newContext()
        await ctx.addInitScript(removeSavePicker)
        contexts.push(ctx)
        pages.push(await ctx.newPage())
    }
    const [creator, ...others] = pages
    await gotoHome(creator)
    await creator.getByRole('button', { name: 'Create session' }).click()
    await creator.waitForURL(/\/session\/\w{5}\?role=initiator/)
    const code = new URL(creator.url()).pathname.split('/').pop()!
    for (const page of others) await page.goto(`/session/${code}?role=answerer`)
    // Full mesh: everyone sees the others as connected.
    for (const page of pages) {
        await expect(page.locator('[data-testid=peer-row][data-state=connected]')).toHaveCount(n - 1, { timeout: 20_000 })
    }
    return { contexts, pages }
}

/** Deterministic pseudo-random bytes (mulberry32), so failures are reproducible. */
export function seededBytes(size: number, seed: number): Buffer {
    const buf = Buffer.allocUnsafe(size)
    let a = seed >>> 0
    let i = 0
    while (i < size) {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        const word = (t ^ (t >>> 14)) >>> 0
        for (let b = 0; b < 4 && i < size; b++, i++) buf[i] = (word >>> (b * 8)) & 0xff
    }
    return buf
}

export function sha256File(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        createReadStream(path)
            .on('data', (d) => hash.update(d))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject)
    })
}

/**
 * Init script: hides showSaveFilePicker, so a receiver exports its file as a
 * download that Playwright captures.
 */
export function removeSavePicker() {
    const w = window as unknown as Record<string, unknown>
    delete w.showSaveFilePicker
    delete (Window.prototype as unknown as Record<string, unknown>).showSaveFilePicker
}
