import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      include: ['src/**/*.ts', 'api/**/*.ts', 'mcp/**/*.ts', 'examples/**/*.ts'],
      thresholds: { lines: 80, statements: 80 },
    },
  },
});
