import { writeFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import { openSession, seededBytes, sha256File } from './helpers'

// Roadmap 3.4: "They don't match" cuts the connection to that peer. Nothing
// passes between the two any more: not chunks of another member's broadcast,
// and not a broadcast of the suspect's own.

interface Stats {
    piecesReceived: Record<string, number>
    piecesSent: Record<string, number>
}

const statsOf = (page: Page) =>
    page.evaluate(() => (window as unknown as { __broadcast: { stats: Stats } }).__broadcast.stats)

const fileNameOf = (page: Page) =>
    page.evaluate(
        () => (window as unknown as { __broadcast: { getView(): { transfer: { fileName: string } | null } } }).__broadcast.getView().transfer?.fileName ?? null,
    )

const selfId = async (page: Page) => (await page.getByTestId('self-peer').getAttribute('data-peer-id'))!
const row = (page: Page, peerId: string) => page.locator(`[data-testid=peer-row][data-peer-id="${peerId}"]`)

test('marking a peer as mismatched disconnects it, and broadcasts no longer pass between us', async ({ browser }, testInfo) => {
    const size = 4 * 1024 * 1024 + 99
    const firstPath = testInfo.outputPath('first.bin')
    await writeFile(firstPath, seededBytes(size, 0x3a7c4))
    const firstHash = await sha256File(firstPath)
    const secondPath = testInfo.outputPath('second.bin')
    await writeFile(secondPath, seededBytes(1024 * 1024, 0x5ec0d))

    const { contexts, pages } = await openSession(browser, 3)
    try {
        const [a, b, c] = pages
        const [aId, , cId] = await Promise.all(pages.map(selfId))

        // A taps "They don't match" for C: both ends lose the link at once.
        await row(a, cId).getByRole('button', { name: "They don't match" }).click()
        await expect(row(a, cId)).toHaveAttribute('data-state', 'failed')
        await expect(row(a, cId).getByTestId('peer-mismatched')).toBeVisible()
        await expect(row(a, cId)).toContainText('Disconnected')
        await expect(row(c, aId)).toHaveAttribute('data-state', 'failed')
        // A can't send any more; B and C are still connected to everyone else.
        await expect(a.locator('input[type=file]')).toBeDisabled()
        await expect(row(b, cId)).toHaveAttribute('data-state', 'connected')

        // B broadcasts: A and C both get the file, but not through each other.
        const downloads = [a, c].map((page) => page.waitForEvent('download'))
        await b.locator('input[type=file]').setInputFiles(firstPath)
        for (const [i, download] of downloads.entries()) {
            const path = testInfo.outputPath(`first-${i}.bin`)
            await (await download).saveAs(path)
            expect(await sha256File(path)).toBe(firstHash)
        }
        const statsA = await statsOf(a)
        const statsC = await statsOf(c)
        expect(statsA.piecesSent[cId] ?? 0).toBe(0)
        expect(statsA.piecesReceived[cId] ?? 0).toBe(0)
        expect(statsC.piecesSent[aId] ?? 0).toBe(0)
        expect(statsC.piecesReceived[aId] ?? 0).toBe(0)
        await expect(b.getByText('Successfully sent first.bin to 2 peers')).toBeVisible()

        // C broadcasts next: B gets it, A never hears of it.
        const bDownload = b.waitForEvent('download')
        await c.locator('input[type=file]').setInputFiles(secondPath)
        expect((await bDownload).suggestedFilename()).toBe('second.bin')
        await expect(c.getByText('Successfully sent second.bin to 1 peer')).toBeVisible()
        expect(await fileNameOf(a)).toBe('first.bin')
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})
