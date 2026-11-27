import { defineConfig, devices } from '@playwright/test'

// Ports are separate from the dev defaults (3000 / 8081) so the test servers
// don't collide with servers you already have running.
const SIGNALING_PORT = 8091
const APP_PORT = 3100

export default defineConfig({
    testDir: 'e2e',
    fullyParallel: false,
    workers: 1,
    retries: 0,
    reporter: 'list',
    // The first `next dev` compile of a page is slow.
    timeout: 120_000,
    use: {
        baseURL: `http://localhost:${APP_PORT}`,
        acceptDownloads: true,
    },
    projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
    webServer: [
        {
            command: 'pnpm exec tsx ../signaling-server/src/index.ts',
            env: { PORT: String(SIGNALING_PORT) },
            url: `http://localhost:${SIGNALING_PORT}/health`,
            reuseExistingServer: false,
        },
        {
            command: `pnpm exec next dev --port ${APP_PORT}`,
            env: { NEXT_PUBLIC_SIGNALING_URL: `ws://localhost:${SIGNALING_PORT}` },
            url: `http://localhost:${APP_PORT}`,
            timeout: 120_000,
            reuseExistingServer: false,
        },
    ],
})
