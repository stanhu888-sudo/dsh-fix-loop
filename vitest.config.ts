import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Blocks any non-loopback `fetch` so a unit test can never reach the network.
    setupFiles: ['./test/support/setup.ts'],
    testTimeout: 15000,
    // A run that collects nothing is a failure, not a success.
    passWithNoTests: false,
    // `test/support/test-integrity-reporter.mjs` fails the run when a test is skipped, focused
    // with `.only`, or lives in a file the include glob can never collect.
    reporters: ['default', './test/support/test-integrity-reporter.mjs'],
  },
})
