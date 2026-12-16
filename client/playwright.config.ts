import { defineConfig, devices } from '@playwright/test'

// Ports are separate from the dev defaults (3000 / 8081) so the test servers
// don't collide with servers you already have running.
export const SIGNALING_PORT = 8091
const APP_PORT = 3100

// E2E_PROD=1 tests production builds of both packages instead of the dev
// servers. The client build goes to its own directory, because it has the test
// signaling URL and the test hooks baked in.
const PROD = !!process.env.E2E_PROD
const signalingCommand = PROD
    ? 'pnpm --dir ../signaling-server build && node ../signaling-server/dist'
    : 'pnpm exec tsx ../signaling-server/src/index.ts'
const appCommand = PROD
    ? `pnpm exec next build && pnpm exec next start --port ${APP_PORT}`
    : `pnpm exec next dev --port ${APP_PORT}`
const prodEnv = { NEXT_DIST_DIR: '.next-e2e', NEXT_PUBLIC_E2E_HOOKS: '1' }

export default defineConfig({
    testDir: 'e2e',
    fullyParallel: false,
    workers: 1,
    retries: 0,
    // On GitHub Actions, failures also show up as annotations on the run.
    reporter: process.env.GITHUB_ACTIONS ? [['list'], ['github']] : 'list',
    // The first `next dev` compile of a page is slow.
    timeout: 120_000,
    use: {
        baseURL: `http://localhost:${APP_PORT}`,
        acceptDownloads: true,
        trace: 'retain-on-failure',
        // The stylesheet imports Google Fonts. Fail those lookups at once, so a slow
        // answer can't hold up a page's load event.
        launchOptions: { args: ['--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND'] },
    },
    projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
    webServer: [
        {
            command: signalingCommand,
            // E2E_HOOKS enables POST /__test/restart (e2e/signaling.spec.ts). Every
            // test browser connects from 127.0.0.1, so the per-address limits are
            // raised (the server's unit tests cover them).
            env: { PORT: String(SIGNALING_PORT), E2E_HOOKS: '1', CREATE_LIMIT: '1000', JOIN_LIMIT: '1000', FAILED_JOIN_LIMIT: '1000' },
            url: `http://localhost:${SIGNALING_PORT}/health`,
            reuseExistingServer: false,
        },
        {
            command: appCommand,
            env: {
                NEXT_PUBLIC_SIGNALING_URL: `ws://localhost:${SIGNALING_PORT}`,
                NEXT_PUBLIC_SHOW_VERIFICATION: '1',
                ...(PROD ? prodEnv : {}),
            },
            url: `http://localhost:${APP_PORT}`,
            timeout: PROD ? 300_000 : 120_000,
            reuseExistingServer: false,
        },
    ],
})
