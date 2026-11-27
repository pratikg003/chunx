import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat, writeFile } from 'node:fs/promises'
import { test, expect, type Browser, type TestInfo } from '@playwright/test'

/** Deterministic pseudo-random bytes (mulberry32), so failures are reproducible. */
function seededBytes(size: number, seed: number): Buffer {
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

function sha256File(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        createReadStream(path)
            .on('data', (d) => hash.update(d))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject)
    })
}

/**
 * Initiator creates a session and sends; answerer joins and receives.
 * The receiver is forced onto the blob-download path so Playwright can
 * capture the file through its `download` event.
 */
async function transfer(browser: Browser, size: number, testInfo: TestInfo) {
    const payloadPath = testInfo.outputPath('payload.bin')
    await writeFile(payloadPath, seededBytes(size, 0xc0ffee))
    const sentHash = await sha256File(payloadPath)

    const removePicker = () => {
        const w = window as unknown as Record<string, unknown>
        delete w.showSaveFilePicker
        delete (Window.prototype as unknown as Record<string, unknown>).showSaveFilePicker
    }

    const senderCtx = await browser.newContext()
    const receiverCtx = await browser.newContext()
    await senderCtx.addInitScript(removePicker)
    await receiverCtx.addInitScript(removePicker)

    try {
        const sender = await senderCtx.newPage()
        const receiver = await receiverCtx.newPage()

        // Sender creates the session.
        await sender.goto('/')
        await sender.getByRole('button', { name: 'Create session' }).click()
        await sender.waitForURL(/\/session\/\w{5}\?role=initiator/)
        const code = new URL(sender.url()).pathname.split('/').pop()!

        // Receiver joins with the code.
        await receiver.goto('/')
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
