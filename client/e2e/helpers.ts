import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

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
