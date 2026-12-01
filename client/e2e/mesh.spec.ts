import { test, expect, type BrowserContext, type Page } from '@playwright/test'
import { gotoHome } from './helpers'

/** Every peer row on `page`, as peerId → verification code (once all are connected). */
async function codesOn(page: Page, expectedPeers: number): Promise<Map<string, string>> {
    const rows = page.getByTestId('peer-row')
    await expect(rows).toHaveCount(expectedPeers)
    await expect(page.locator('[data-testid=peer-row][data-state=connected]')).toHaveCount(expectedPeers)
    await expect(page.locator('[data-testid=peer-row] [data-testid=verification-code]')).toHaveCount(expectedPeers)

    const codes = new Map<string, string>()
    for (const row of await rows.all()) {
        const peerId = await row.getAttribute('data-peer-id')
        const code = await row.getByTestId('verification-code').textContent()
        expect(code).toMatch(/^[a-z]+( [a-z]+){3}$/)
        codes.set(peerId!, code!)
    }
    return codes
}

// Roadmap 2.2: four members connect to each other (6 pairs), each pair shows
// the same code on both sides, and a member leaving doesn't break the rest.
test('four peers form a full mesh with matching verification codes', async ({ browser }) => {
    const contexts: BrowserContext[] = []
    try {
        const creatorCtx = await browser.newContext()
        contexts.push(creatorCtx)
        const creator = await creatorCtx.newPage()
        await gotoHome(creator)
        await creator.getByRole('button', { name: 'Create session' }).click()
        await creator.waitForURL(/\/session\/\w{5}\?role=initiator/)
        const code = new URL(creator.url()).pathname.split('/').pop()!

        const pages = [creator]
        for (let i = 0; i < 3; i++) {
            const ctx = await browser.newContext()
            contexts.push(ctx)
            const page = await ctx.newPage()
            await page.goto(`/session/${code}?role=answerer`)
            pages.push(page)
        }

        const selfIds: string[] = []
        for (const page of pages) {
            const self = page.getByTestId('self-peer')
            await expect(self).toBeVisible()
            selfIds.push((await self.getAttribute('data-peer-id'))!)
        }
        expect(new Set(selfIds).size).toBe(4)

        const codes = await Promise.all(pages.map((p) => codesOn(p, 3)))
        for (let i = 0; i < 4; i++) {
            expect([...codes[i].keys()].sort()).toEqual(selfIds.filter((_, j) => j !== i).sort())
            for (let j = i + 1; j < 4; j++) {
                expect(codes[i].get(selfIds[j]), `pair ${i}-${j}`).toBe(codes[j].get(selfIds[i]))
            }
        }

        // Close the last member: it disappears everywhere, the rest stay connected.
        await contexts.pop()!.close()
        const leftId = selfIds.pop()!
        pages.pop()
        for (const page of pages) {
            await expect(page.locator(`[data-testid=peer-row][data-peer-id="${leftId}"]`)).toHaveCount(0)
        }
        const after = await Promise.all(pages.map((p) => codesOn(p, 2)))
        after.forEach((m, i) => {
            for (const [peerId, c] of m) expect(c).toBe(codes[i].get(peerId))
        })
    } finally {
        for (const ctx of contexts) await ctx.close()
    }
})
