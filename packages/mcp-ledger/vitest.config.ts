import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Every ledger is a SQLite file, and a hosted Windows runner can take over 10 s to write one.
    testTimeout: 30_000,
  },
});
