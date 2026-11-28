import { stat, writeFile } from 'node:fs/promises'
import { test, expect, type Download, type Page, type TestInfo } from '@playwright/test'
import { openSession, seededBytes, sha256File } from './helpers'

// Roadmap 2.7: a broadcast survives peers leaving. 1→3 as in broadcast.spec,
// then one receiver's page closes mid-transfer, or the sender's page closes
// once every chunk exists among the receivers. The rest still end up with
// the exact file.

const SIZE = 24 * 1024 * 1024 + 4321
const CHUNK_COUNT = Math.ceil(SIZE / (64 * 1024))

type View = { transfer: { role: string; progress: number; phase: string } | null }
type Stats = { covered: number }
const broadcastOf = (page: Page) =>
    page.evaluate(() => {
        const b = (window as unknown as { __broadcast: { getView(): View; stats: Stats | null } }).__broadcast
        return { view: b.getView(), stats: b.stats }
    })

async function payload(testInfo: TestInfo, seed: number) {
    const path = testInfo.outputPath('payload.bin')
    await writeFile(path, seededBytes(SIZE, seed))
    return { path, hash: await sha256File(path) }
}

async function expectReceived(downloads: Promise<Download>[], hash: string, testInfo: TestInfo) {
    for (const [i, download] of downloads.entries()) {
        const d = await download
        const path = testInfo.outputPath(`received-${i}.bin`)
        await d.saveAs(path)
        expect((await stat(path)).size).toBe(SIZE)
        expect(await sha256File(path), `receiver ${i}`).toBe(hash)
    }
}

test('the other receivers finish when one closes its page mid-transfer', async ({ browser }, testInfo) => {
    const sent = await payload(testInfo, 0xc4024)
    const { contexts, pages } = await openSession(browser, 4)
    try {
        const [sender, a, quitter, c] = pages
        const downloads = [a, c].map((page) => page.waitForEvent('download'))
        await sender.locator('input[type=file]').setInputFiles(sent.path)

        // Close it once it holds 30% of the file.
        await expect
            .poll(async () => (await broadcastOf(quitter)).view.transfer?.progress ?? 0, { intervals: [100], timeout: 60_000 })
            .toBeGreaterThanOrEqual(0.3)
        await quitter.close()

        await expectReceived(downloads, sent.hash, testInfo)
        await expect(sender.getByText('Successfully sent payload.bin to 2 peers (1 declined or disconnected)')).toBeVisible()
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})

test('receivers finish without the sender once every chunk exists among them', async ({ browser }, testInfo) => {
    const sent = await payload(testInfo, 0x5e4d)
    const { contexts, pages } = await openSession(browser, 4)
    try {
        const [sender, ...receivers] = pages
        const downloads = receivers.map((page) => page.waitForEvent('download'))
        await sender.locator('input[type=file]').setInputFiles(sent.path)

        await expect
            .poll(async () => (await broadcastOf(sender)).stats?.covered ?? 0, { intervals: [100], timeout: 60_000 })
            .toBe(CHUNK_COUNT)
        await sender.close()
        const progress = await Promise.all(receivers.map(async (r) => (await broadcastOf(r)).view.transfer?.progress ?? 0))
        console.log(`[churn] sender left with the receivers at ${progress.map((p) => `${Math.floor(p * 100)}%`).join(', ')}`)

        // Those still receiving say so, and every receiver ends up with the file.
        if (progress.some((p) => p < 1)) await expect(receivers[progress.findIndex((p) => p < 1)].getByTestId('sender-left')).toBeVisible()
        await expectReceived(downloads, sent.hash, testInfo)
        // The lock went with the sender.
        for (const page of receivers) await expect(page.getByTestId('broadcast-busy')).toHaveCount(0)
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})
