import { stat, writeFile } from 'node:fs/promises'
import { test, expect, type Download, type Page, type TestInfo } from '@playwright/test'
import { gotoHome, openSession, routeSignaling, seededBytes, sha256File, SIGNALING_HTTP } from './helpers'

// Roadmap 3.3: losing the signaling socket is shown, recovered from, and
// doesn't touch the WebRTC links, so a broadcast carries on. The server keeps
// a member's place for 15 s, and a restarted server gets its sessions back
// from the members.

const SIZE = 24 * 1024 * 1024 + 777

type View = { transfer: { role: string; progress: number; phase: string } | null; lockHolder: string | null }
const viewOf = (page: Page) =>
    page.evaluate(() => (window as unknown as { __broadcast: { getView(): View } }).__broadcast.getView())

async function payload(testInfo: TestInfo, name: string, size: number, seed: number) {
    const path = testInfo.outputPath(name)
    await writeFile(path, seededBytes(size, seed))
    return { path, size, hash: await sha256File(path) }
}

async function expectReceived(downloads: Promise<Download>[], sent: { size: number; hash: string }, testInfo: TestInfo) {
    for (const [i, download] of downloads.entries()) {
        const d = await download
        const path = testInfo.outputPath(`received-${i}-${d.suggestedFilename()}`)
        await d.saveAs(path)
        expect((await stat(path)).size).toBe(sent.size)
        expect(await sha256File(path), `receiver ${i}`).toBe(sent.hash)
    }
}

/** Waits until `page` holds at least `fraction` of the file it is receiving. */
async function receivedAtLeast(page: Page, fraction: number) {
    await expect
        .poll(async () => (await viewOf(page)).transfer?.progress ?? 0, { intervals: [100], timeout: 60_000 })
        .toBeGreaterThanOrEqual(fraction)
}

const banner = (page: Page) => page.getByTestId('connection-banner')

test("the sender's signaling socket drops mid-broadcast: it reconnects, and the broadcast finishes", async ({ browser }, testInfo) => {
    const sent = await payload(testInfo, 'payload.bin', SIZE, 0x3a3)
    const { contexts, pages, cutters } = await openSession(browser, 3, { routeSignaling: true })
    try {
        const [sender, ...receivers] = pages
        const downloads = receivers.map((page) => page.waitForEvent('download'))
        await sender.locator('input[type=file]').setInputFiles(sent.path)
        await receivedAtLeast(receivers[0], 0.2)

        cutters[0].cut(4000)
        await expect(banner(sender)).toHaveAttribute('data-state', 'reconnecting')
        // Back within the grace period: the banner goes, nobody saw it leave.
        await expect(banner(sender)).toHaveCount(0, { timeout: 15_000 })

        await expectReceived(downloads, sent, testInfo)
        await expect(sender.getByText('Successfully sent payload.bin to 2 peers', { exact: true })).toBeVisible()
        for (const page of pages) {
            await expect(page.locator('[data-testid=peer-row][data-state=connected]')).toHaveCount(2)
            await expect(page.getByTestId('broadcast-busy')).toHaveCount(0, { timeout: 15_000 })
        }
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})

test('the signaling server restarts mid-broadcast: the session is restored and the broadcast finishes', async ({ browser, request }, testInfo) => {
    const sent = await payload(testInfo, 'payload.bin', SIZE, 0x4e57)
    const { contexts, pages } = await openSession(browser, 3)
    try {
        const [sender, ...receivers] = pages
        const downloads = receivers.map((page) => page.waitForEvent('download'))
        await sender.locator('input[type=file]').setInputFiles(sent.path)
        await receivedAtLeast(receivers[0], 0.2)

        // Forgets every session and refuses connections for 3 s.
        expect((await request.post(`${SIGNALING_HTTP}/__test/restart?downMs=3000`)).ok()).toBe(true)
        for (const page of pages) await expect(banner(page)).toBeVisible()

        await expectReceived(downloads, sent, testInfo)
        await expect(sender.getByText('Successfully sent payload.bin to 2 peers', { exact: true })).toBeVisible()
        for (const page of pages) {
            await expect(banner(page)).toHaveCount(0, { timeout: 15_000 })
            await expect(page.locator('[data-testid=peer-row][data-state=connected]')).toHaveCount(2)
        }

        // The restored session works: once the lock is free (at the latest
        // when the restore window closes), another member can broadcast.
        const next = await payload(testInfo, 'second.bin', 300 * 1024 + 5, 0x5ec0)
        const [newSender, other] = receivers
        for (const page of pages) await expect.poll(async () => (await viewOf(page)).lockHolder, { timeout: 30_000 }).toBeNull()
        const secondDownloads = [sender, other].map((page) => page.waitForEvent('download'))
        await newSender.locator('input[type=file]').setInputFiles(next.path)
        await expectReceived(secondDownloads, next, testInfo)
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})

test('"Create session" says so when the server is unreachable', async ({ browser }) => {
    const ctx = await browser.newContext()
    try {
        const cutter = await routeSignaling(ctx)
        cutter.cut(60_000)
        const page = await ctx.newPage()
        await gotoHome(page)
        await page.getByRole('button', { name: 'Create session' }).click()
        await expect(page.getByText("Can't reach the server", { exact: false })).toBeVisible({ timeout: 6_000 })
        await expect(page.getByRole('button', { name: 'Create session' })).toBeEnabled()
        expect(page.url()).not.toContain('/session/')
    } finally {
        await ctx.close()
    }
})
