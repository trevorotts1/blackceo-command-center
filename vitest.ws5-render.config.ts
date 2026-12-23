import './tests/setup/no-real-launchctl';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

// WS5 step 1 — the three screen renders over a seeded database in the lane.
// Kept separate from vitest.component.config.ts so that shared include list
// stays untouched. Run: npx vitest run --config vitest.ws5-render.config.ts
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup/jsdom-storage.ts', './tests/unit/ws5/jsdom-observers.ts'],
    include: ['tests/unit/ws5/*.render.test.tsx'],
    env: { NODE_ENV: 'test' },
    testTimeout: 30000,
    // Building the seeded SQLite file in beforeAll can exceed the 10s default
    // on a loaded operator Mac; the seed itself is unchanged.
    hookTimeout: 90000,
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, 'src') },
  },
});
