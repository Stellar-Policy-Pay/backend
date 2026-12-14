import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      include: ['src/**/*.ts', 'api/**/*.ts', 'mcp/**/*.ts', 'examples/**/*.ts'],
      thresholds: { lines: 80, statements: 80 },
    },
  },
});
