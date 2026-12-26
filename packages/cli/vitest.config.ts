import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The meter keeps its budget in a SQLite file and starts real child processes: both can take
    // over 10 s on a hosted Windows runner.
    testTimeout: 30_000,
  },
});
