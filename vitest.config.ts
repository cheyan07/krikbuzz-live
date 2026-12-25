import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    setupFiles: ['tests/env.ts'],
    fileParallelism: false,
    hookTimeout: 30000,
    testTimeout: 30000,
    include: ['tests/**/*.test.ts'],
  },
});
