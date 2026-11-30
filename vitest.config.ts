import { defineConfig } from 'vitest/config'

// Each test file boots its own in-memory Postgres, so files run one at a time
// to keep memory flat on small machines.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
