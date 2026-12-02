import { stat, writeFile } from 'node:fs/promises'
import { test, expect, type Browser, type TestInfo } from '@playwright/test'
import { gotoHome, removeSavePicker, seededBytes, sha256File } from './helpers'

/**
 * Initiator creates a session and broadcasts to the one answerer that joins.
 * The receiver is forced onto the download path (no save picker) so
 * Playwright can capture the file through its `download` event.
 */
async function transfer(browser: Browser, size: number, testInfo: TestInfo) {
    const payloadPath = testInfo.outputPath('payload.bin')
    await writeFile(payloadPath, seededBytes(size, 0xc0ffee))
    const sentHash = await sha256File(payloadPath)

    const senderCtx = await browser.newContext()
    const receiverCtx = await browser.newContext()
    await senderCtx.addInitScript(removeSavePicker)
    await receiverCtx.addInitScript(removeSavePicker)

    try {
        const sender = await senderCtx.newPage()
        const receiver = await receiverCtx.newPage()

        // Sender creates the session.
        await gotoHome(sender)
        await sender.getByRole('button', { name: 'Create session' }).click()
        await sender.waitForURL(/\/session\/\w{5}\?role=initiator/)
        const code = new URL(sender.url()).pathname.split('/').pop()!

        // Receiver joins with the code.
        await gotoHome(receiver)
        expect(await receiver.evaluate(() => 'showSaveFilePicker' in window)).toBe(false)
        await receiver.getByPlaceholder('ENTER CODE').fill(code)
        await receiver.getByRole('button', { name: 'Join' }).click()

        await expect(sender.getByText('Securely connected via WebRTC')).toBeVisible()
        await expect(receiver.getByText('Securely connected via WebRTC')).toBeVisible()

        // Both sides derive the same verification code from the DTLS fingerprints.
        const senderCode = sender.getByTestId('verification-code')
        const receiverCode = receiver.getByTestId('verification-code')
        await expect(senderCode).toHaveText(/^[a-z]+( [a-z]+){3}$/)
        await expect(receiverCode).toHaveText(/^[a-z]+( [a-z]+){3}$/)
        expect(await senderCode.textContent()).toBe(await receiverCode.textContent())
        await sender.getByRole('button', { name: 'Codes match' }).click()
        await expect(sender.getByText('Verified: codes match')).toBeVisible()

        const downloadPromise = receiver.waitForEvent('download')
        await sender.locator('input[type=file]').setInputFiles(payloadPath)

        const download = await downloadPromise
        expect(download.suggestedFilename()).toBe('payload.bin')
        const receivedPath = testInfo.outputPath('received.bin')
        await download.saveAs(receivedPath)

        expect((await stat(receivedPath)).size).toBe(size)
        expect(await sha256File(receivedPath)).toBe(sentHash)
        await expect(sender.getByText('Successfully sent payload.bin')).toBeVisible()

        // The result stays once the receiver has gone and nobody is connected.
        await receiverCtx.close()
        await expect(sender.locator('[data-testid=peer-row]')).toHaveCount(0, { timeout: 20_000 })
        await expect(sender.getByText('Successfully sent payload.bin')).toBeVisible()
    } finally {
        await senderCtx.close()
        await receiverCtx.close()
    }
}

// Not a multiple of the 64 KB chunk size, so the last chunk is partial.
test('1:1 transfer of ~5 MB arrives intact', async ({ browser }, testInfo) => {
    await transfer(browser, 5 * 1024 * 1024 + 12345, testInfo)
})

test('1:1 transfer of ~100 MB arrives intact (flow control)', async ({ browser }, testInfo) => {
    test.skip(!process.env.E2E_LARGE, 'set E2E_LARGE=1 to run')
    test.setTimeout(300_000)
    await transfer(browser, 100 * 1024 * 1024 + 4321, testInfo)
})
