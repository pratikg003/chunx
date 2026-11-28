import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'

// Drives the OPFS chunk store (lib/chunkStore/opfs.ts) in Chromium through the
// dev harness page, which exposes the module as window.__chunkStore.

const CHUNK = 64 * 1024
// 11 chunks, the last one partial.
const SIZE = 10 * CHUNK + 1234

/** Byte k of the test file. Same formula in Node and in the page. */
const byteAt = (k: number) => (k * 7 + (k >> 8)) & 0xff

function expectedSha256(size: number): string {
    const buf = Buffer.alloc(size)
    for (let k = 0; k < size; k++) buf[k] = byteAt(k)
    return createHash('sha256').update(buf).digest('hex')
}

// Helpers installed in every page before it loads.
function installHelpers() {
    const w = window as unknown as Record<string, unknown>
    const byteAt = (k: number) => (k * 7 + (k >> 8)) & 0xff
    w.__t = {
        meta: (size: number, chunkSize: number) => ({
            name: 'stored.bin',
            size,
            mimeType: 'application/x-test',
            chunkSize,
            chunkCount: Math.ceil(size / chunkSize),
        }),
        chunk: (i: number, size: number, chunkSize: number) => {
            const start = i * chunkSize
            const len = Math.min(chunkSize, size - start)
            return Uint8Array.from({ length: len }, (_, j) => byteAt(start + j))
        },
        /** Names of the directories under chunx-stores/ (empty if it doesn't exist). */
        storeDirs: async () => {
            const root = await navigator.storage.getDirectory()
            let dir
            try {
                dir = await root.getDirectoryHandle('chunx-stores')
            } catch {
                return []
            }
            const names: string[] = []
            for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name)
            return names.sort()
        },
    }
}

type Helpers = {
    meta: (size: number, chunkSize: number) => import('../lib/chunkStore').ChunkStoreMeta
    chunk: (i: number, size: number, chunkSize: number) => Uint8Array
    storeDirs: () => Promise<string[]>
}
type Win = Window & { __t: Helpers; __live?: import('../lib/chunkStore').ChunkStore }

async function openHarness(page: Page) {
    await page.addInitScript(installHelpers)
    await page.goto('/dev/chunk-store')
    await page.waitForFunction(() => !!window.__chunkStore)
}

test.beforeEach(async ({ page }) => {
    await openHarness(page)
})

test('OPFS store: out-of-order puts, bitfield, read-back and export to a handle', async ({ page }) => {
    const r = await page.evaluate(async ({ SIZE, CHUNK }) => {
        const t = (window as unknown as Win).__t
        const { OpfsChunkStore } = window.__chunkStore!
        const meta = t.meta(SIZE, CHUNK)
        const store = await OpfsChunkStore.create(meta)
        const dirsWhileOpen = await t.storeDirs()

        const order = [10, 3, 7, 0, 5, 1, 9, 2, 8, 4, 6]
        const bitfields: number[][] = []
        for (const [n, i] of order.entries()) {
            await store.put(i, t.chunk(i, SIZE, CHUNK))
            if (n === 2) bitfields.push(Array.from(store.bitfield()))
        }
        // A duplicate put is a no-op and doesn't overwrite.
        await store.put(3, new Uint8Array(CHUNK).fill(0xee))

        const errors: string[] = []
        for (const bad of [
            () => store.put(0, new Uint8Array(CHUNK - 1)),
            () => store.put(10, new Uint8Array(CHUNK)),
            () => store.put(11, new Uint8Array(1234)),
        ]) {
            try { await bad(); errors.push('accepted') } catch (e) { errors.push((e as Error).name) }
        }

        let readBackOk = true
        for (let i = 0; i < meta.chunkCount; i++) {
            const got = await store.get(i)
            const want = t.chunk(i, SIZE, CHUNK)
            if (got.length !== want.length || got.some((b, k) => b !== want[k])) readBackOk = false
        }
        bitfields.push(Array.from(store.bitfield()))
        const complete = store.isComplete()

        const root = await navigator.storage.getDirectory()
        const target = await root.getFileHandle('export-target.bin', { create: true })
        // Reads issued while the first export seals the file still succeed
        // (a finished receiver keeps serving peers while it saves).
        const exporting = store.export({ kind: 'handle', handle: target })
        const during = await Promise.allSettled(Array.from({ length: meta.chunkCount }, (_, i) => store.get(i)))
        await exporting
        const readDuringExportOk = during.every(
            (d, i) => d.status === 'fulfilled' && d.value.length === t.chunk(i, SIZE, CHUNK).length && d.value[0] === t.chunk(i, SIZE, CHUNK)[0],
        )
        const out = new Uint8Array(await (await target.getFile()).arrayBuffer())
        let exportOk = out.length === SIZE
        for (let k = 0; exportOk && k < SIZE; k++) if (out[k] !== ((k * 7 + (k >> 8)) & 0xff)) exportOk = false
        await root.removeEntry('export-target.bin')

        // Sealed after export: still readable (to serve peers), no more puts.
        const last = await store.get(10)
        const sealedReadOk = last.length === 1234 && last[0] === t.chunk(10, SIZE, CHUNK)[0]
        let sealedPut = ''
        try { await store.put(0, t.chunk(0, SIZE, CHUNK)) } catch (e) { sealedPut = (e as Error).name }
        const dirsSealed = await t.storeDirs()

        await store.abort()
        let afterAbort = ''
        try { store.bitfield() } catch (e) { afterAbort = (e as Error).name }

        return {
            kind: store.kind, id: store.id, dirsWhileOpen, bitfields, errors, readBackOk, complete,
            exportOk, readDuringExportOk, sealedReadOk, sealedPut, dirsSealed, afterAbort, dirsAfter: await t.storeDirs(),
        }
    }, { SIZE, CHUNK })

    expect(r.kind).toBe('opfs')
    expect(r.dirsWhileOpen).toEqual([r.id])
    // After chunks 10, 3 and 7: byte 0 = 0b0001_0001, byte 1 = 0b0010_0000.
    expect(r.bitfields[0]).toEqual([0b0001_0001, 0b0010_0000])
    expect(r.bitfields[1]).toEqual([0xff, 0b1110_0000])
    expect(r.errors).toEqual(['ChunkStoreError', 'ChunkStoreError', 'ChunkStoreError'])
    expect(r.readBackOk).toBe(true)
    expect(r.complete).toBe(true)
    expect(r.exportOk).toBe(true)
    expect(r.readDuringExportOk).toBe(true)
    expect(r.sealedReadOk).toBe(true)
    expect(r.sealedPut).toBe('ChunkStoreError')
    expect(r.dirsSealed).toEqual([r.id])
    expect(r.afterAbort).toBe('ChunkStoreError')
    expect(r.dirsAfter).toEqual([])
})

test('OPFS store: download export delivers the file and cleans up afterwards', async ({ page }, testInfo) => {
    const downloadPromise = page.waitForEvent('download')
    const id = await page.evaluate(async ({ SIZE, CHUNK }) => {
        const t = (window as unknown as Win).__t
        const store = await window.__chunkStore!.OpfsChunkStore.create(t.meta(SIZE, CHUNK), { downloadCleanupMs: 1000 })
        for (let i = store.meta.chunkCount - 1; i >= 0; i--) await store.put(i, t.chunk(i, SIZE, CHUNK))
        await store.export({ kind: 'download' })
        await store.abort()
        return store.id
    }, { SIZE, CHUNK })

    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('stored.bin')
    const path = testInfo.outputPath('stored.bin')
    await download.saveAs(path)
    const bytes = await readFile(path)
    expect(bytes.length).toBe(SIZE)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(expectedSha256(SIZE))

    // abort() keeps the OPFS copy until downloadCleanupMs after the download started, then it goes.
    await expect.poll(() => page.evaluate(() => (window as unknown as Win).__t.storeDirs())).not.toContain(id)
})

test('OPFS store: abort deletes the data and closes the store', async ({ page }) => {
    const r = await page.evaluate(async ({ CHUNK }) => {
        const t = (window as unknown as Win).__t
        const store = await window.__chunkStore!.OpfsChunkStore.create(t.meta(3 * CHUNK, CHUNK))
        await store.put(1, t.chunk(1, 3 * CHUNK, CHUNK))
        const before = await t.storeDirs()
        await store.abort()
        await store.abort()
        const errors: string[] = []
        for (const op of [() => store.get(1), () => store.put(0, t.chunk(0, 3 * CHUNK, CHUNK))]) {
            try { await op(); errors.push('ok') } catch (e) { errors.push((e as Error).name) }
        }
        return { id: store.id, before, after: await t.storeDirs(), has: store.has(1), errors }
    }, { CHUNK })

    expect(r.before).toEqual([r.id])
    expect(r.after).toEqual([])
    expect(r.has).toBe(false)
    expect(r.errors).toEqual(['ChunkStoreError', 'ChunkStoreError'])
})

test('OPFS store: leftovers from a crash are swept, live stores in other tabs survive', async ({ page, context }) => {
    // A live store in this tab.
    const liveId = await page.evaluate(async ({ CHUNK }) => {
        const w = window as unknown as Win
        w.__live = await window.__chunkStore!.OpfsChunkStore.create(w.__t.meta(2 * CHUNK, CHUNK))
        await w.__live.put(0, w.__t.chunk(0, 2 * CHUNK, CHUNK))
        return (w.__live as unknown as { id: string }).id
    }, { CHUNK })

    // A second tab plants a leftover directory with no lock behind it, then
    // creates a store of its own, which sweeps first.
    const other = await context.newPage()
    await openHarness(other)
    const r = await other.evaluate(async ({ CHUNK }) => {
        const t = (window as unknown as Win).__t
        const root = await navigator.storage.getDirectory()
        const stores = await root.getDirectoryHandle('chunx-stores', { create: true })
        const stale = await stores.getDirectoryHandle('stale-from-crash', { create: true })
        const f = await (await stale.getFileHandle('data', { create: true })).createWritable()
        await f.write(new Uint8Array(100))
        await f.close()
        const planted = await t.storeDirs()

        const store = await window.__chunkStore!.createChunkStore(t.meta(CHUNK, CHUNK))
        const afterCreate = await t.storeDirs()
        await store.abort()
        return { planted, kind: store.kind, afterCreate }
    }, { CHUNK })

    expect(r.planted).toContain('stale-from-crash')
    expect(r.planted).toContain(liveId)
    expect(r.kind).toBe('opfs')
    expect(r.afterCreate).not.toContain('stale-from-crash')
    expect(r.afterCreate).toContain(liveId)

    // The live store still works.
    const ok = await page.evaluate(async ({ CHUNK }) => {
        const w = window as unknown as Win
        const got = await w.__live!.get(0)
        const want = w.__t.chunk(0, 2 * CHUNK, CHUNK)
        await w.__live!.abort()
        return got.length === want.length && got.every((b, k) => b === want[k])
    }, { CHUNK })
    expect(ok).toBe(true)
    await other.close()
})
