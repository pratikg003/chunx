import { test, expect } from '@playwright/test'

// Roadmap 2.8: joining a full or unknown session shows why, in the page.

test('a full session and an unknown code each show a clear message', async ({ browser }) => {
    const ctx = await browser.newContext()
    try {
        // Create a session and fill its 8 places with bare signaling sockets
        // (no WebRTC needed), from the home page.
        const filler = await ctx.newPage()
        await filler.goto('/')
        const code = await filler.evaluate(async (url) => {
            const open = () => new Promise<WebSocket>((resolve) => {
                const ws = new WebSocket(url)
                ;((window as unknown as { __sockets?: WebSocket[] }).__sockets ??= []).push(ws)
                ws.onopen = () => resolve(ws)
            })
            const reply = (ws: WebSocket, msg: object) => new Promise<{ type: string; code?: string }>((resolve) => {
                ws.onmessage = (e) => resolve(JSON.parse(e.data))
                ws.send(JSON.stringify(msg))
            })
            const { code } = await reply(await open(), { type: 'CREATE_SESSION' })
            for (let i = 0; i < 8; i++) {
                const r = await reply(await open(), { type: 'JOIN_SESSION', code })
                if (r.type !== 'JOINED') throw new Error(`filler ${i}: ${r.type}`)
            }
            return code!
        }, 'ws://localhost:8091')

        const late = await ctx.newPage()
        await late.goto(`/session/${code}?role=answerer`)
        await expect(late.getByTestId('join-error')).toHaveAttribute('data-kind', 'full')
        await expect(late.getByText('This session is full')).toBeVisible()
        await expect(late.getByText('already has 8 people in it')).toBeVisible()

        await late.goto('/session/ZZZZZZ?role=answerer')
        await expect(late.getByTestId('join-error')).toHaveAttribute('data-kind', 'not-found')
        await expect(late.getByText('Session not found')).toBeVisible()
        await expect(late.getByTestId('join-error').locator('.font-mono')).toHaveText('ZZZZZZ')
    } finally {
        await ctx.close()
    }
})
