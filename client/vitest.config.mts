import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // FileReceiver's blob fallback needs window, document and URL.createObjectURL.
    environment: 'happy-dom',
    include: ['lib/**/*.test.ts'],
  },
})
