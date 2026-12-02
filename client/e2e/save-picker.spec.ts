import { writeFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import { gotoHome, removeSavePicker, seededBytes, sha256File, stubSavePicker, type SavedFile } from './helpers'

/**
 * The Chrome/Edge path: the receiver has a save picker (a stub that hashes
 * what it is given), so nothing downloads by itself. The sender leaves before
 * the receiver saves; the file must still be savable, and leaving with it
 * unsaved must ask first.
 */
test('a receiver saves through the picker after the sender has left', async ({ browser }, testInfo) => {
    const size = 5 * 1024 * 1024 + 777
    const payloadPath = testInfo.outputPath('payload.bin')
    await writeFile(payloadPath, seededBytes(size, 0x5a7e))
    const sentHash = await sha256File(payloadPath)

    const senderCtx = await browser.newContext()
    const receiverCtx = await browser.newContext()
    await senderCtx.addInitScript(removeSavePicker)
    await receiverCtx.addInitScript(stubSavePicker)

    try {
        const sender = await senderCtx.newPage()
        const receiver = await receiverCtx.newPage()

        await gotoHome(sender)
        await sender.getByRole('button', { name: 'Create session' }).click()
        await sender.waitForURL(/\/session\/\w{5}\?role=initiator/)
        const code = new URL(sender.url()).pathname.split('/').pop()!

        // Join through the home page, so that Back is a client-side navigation.
        await gotoHome(receiver)
        expect(await receiver.evaluate(() => typeof (window as unknown as Record<string, unknown>).showSaveFilePicker)).toBe('function')
        await receiver.getByPlaceholder('ENTER CODE').fill(code)
        await receiver.getByRole('button', { name: 'Join' }).click()
        await expect(sender.getByText('Securely connected via WebRTC')).toBeVisible()
        await expect(receiver.getByText('Securely connected via WebRTC')).toBeVisible()

        await sender.locator('input[type=file]').setInputFiles(payloadPath)
        await expect(receiver.getByText('payload.bin has arrived')).toBeVisible({ timeout: 30_000 })
        await expect(sender.getByText('Successfully sent payload.bin')).toBeVisible()

        // The sender leaves. The receiver is alone, and can still save.
        await sender.close()
        await expect(receiver.locator('[data-testid=peer-row]')).toHaveCount(0, { timeout: 20_000 })
        await expect(receiver.locator('input[type=file]')).toHaveCount(0)
        const save = receiver.getByRole('button', { name: 'Save as…' })
        await expect(save).toBeVisible()

        // Leaving now would throw the file away: every way out asks first.
        await receiver.getByRole('button', { name: '← Back to Home' }).click()
        await stay(receiver, /isn't saved/)

        await receiver.evaluate(() => history.back())
        await stay(receiver, /isn't saved/)

        const dialog = receiver.waitForEvent('dialog')
        await receiver.close({ runBeforeUnload: true })
        const prompt = await dialog
        expect(prompt.type()).toBe('beforeunload')
        await prompt.dismiss()
        expect(receiver.isClosed()).toBe(false)

        // Save from a real click, and check what the picker was given.
        await save.click()
        await expect(receiver.getByText('Successfully downloaded payload.bin')).toBeVisible()
        const saved = await receiver.waitForFunction(() => (window as unknown as { __saved?: unknown }).__saved).then((h) => h.jsonValue() as Promise<SavedFile>)
        expect(saved).toEqual({ name: 'payload.bin', size, sha256: sentHash, activated: true })

        // Saved: leaving no longer asks.
        await receiver.getByRole('button', { name: '← Back to Home' }).click()
        await receiver.waitForURL((url) => url.pathname === '/')
    } finally {
        await senderCtx.close()
        await receiverCtx.close()
    }
})

/** The leave prompt is showing `message`: choose Stay, and check we're still in the session. */
async function stay(page: Page, message: RegExp) {
    const modal = page.getByRole('dialog', { name: 'Leave this session?' })
    await expect(modal).toBeVisible()
    await expect(modal).toContainText(message)
    await modal.getByRole('button', { name: 'Stay' }).click()
    await expect(modal).toBeHidden()
    await expect(page).toHaveURL(/\/session\/\w{5}/)
}
