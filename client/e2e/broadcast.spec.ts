import { stat, writeFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import { openSession, seededBytes, sha256File } from './helpers'

// Roadmap 2.6: one member broadcasts to three others over the mesh. Every
// receiver ends up with the exact file, receivers pass chunks to each other,
// and the others see that a broadcast is in progress while it runs. Roadmap
// 2.8: the sender's peer list shows each receiver's progress.

interface Stats {
    senderId: string
    piecesReceived: Record<string, number>
    piecesSent: Record<string, number>
    bytesSent: number
    corrupt: number
}

const statsOf = (page: Page) =>
    page.evaluate(() => (window as unknown as { __broadcast: { stats: Stats } }).__broadcast.stats)

test('one sender broadcasts to three receivers, who trade chunks with each other', async ({ browser }, testInfo) => {
    // Not a multiple of the 64 KB chunk size, so the last chunk is partial.
    const size = 24 * 1024 * 1024 + 4321
    const payloadPath = testInfo.outputPath('payload.bin')
    await writeFile(payloadPath, seededBytes(size, 0xb10ad))
    const sentHash = await sha256File(payloadPath)

    const { contexts, pages } = await openSession(browser, 4)
    try {
        const [sender, ...receivers] = pages

        const downloads = receivers.map((page) => page.waitForEvent('download'))
        await sender.locator('input[type=file]').setInputFiles(payloadPath)

        // While it runs, nobody else can start a broadcast.
        for (const page of receivers) {
            await expect(page.getByTestId('broadcast-busy')).toContainText('Broadcast in progress')
            await expect(page.locator('input[type=file]')).toBeDisabled()
        }

        for (const [i, download] of downloads.entries()) {
            const d = await download
            expect(d.suggestedFilename()).toBe('payload.bin')
            const path = testInfo.outputPath(`received-${i}.bin`)
            await d.saveAs(path)
            expect((await stat(path)).size).toBe(size)
            expect(await sha256File(path), `receiver ${i}`).toBe(sentHash)
        }

        await expect(sender.getByText('Successfully sent payload.bin to 3 peers')).toBeVisible()
        // The sender's peer list shows every receiver with the whole file.
        await expect(sender.locator('[data-testid=peer-row] [data-testid=peer-progress][data-status=done]')).toHaveCount(3)
        // The lock is released once everyone is done.
        for (const page of receivers) await expect(page.getByTestId('broadcast-busy')).toHaveCount(0)

        // Receivers passed chunks on to each other, not only fetched them from the sender.
        let fromPeers = 0
        for (const page of receivers) {
            const s = await statsOf(page)
            expect(s.corrupt).toBe(0)
            for (const [peer, n] of Object.entries(s.piecesReceived)) if (peer !== s.senderId) fromPeers += n
        }
        const chunkCount = Math.ceil(size / (64 * 1024))
        const senderStats = await statsOf(sender)
        console.log(
            `[broadcast] chunks from other receivers: ${fromPeers} of ${3 * chunkCount}; ` +
                `sender upload ${(senderStats.bytesSent / size).toFixed(2)}x the file`,
        )
        expect(fromPeers).toBeGreaterThan(0)
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})
