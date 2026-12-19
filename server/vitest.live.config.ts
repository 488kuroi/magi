import { defineConfig } from 'vitest/config'

/** Live suite: real vendor APIs on the user's personal test spaces (Linear 488kuroi, Jira KAN/SAM1, Notion test_token). */
export default defineConfig({ test: { include: ['test/live/**/*.test.ts'], fileParallelism: false, testTimeout: 60000 } })
