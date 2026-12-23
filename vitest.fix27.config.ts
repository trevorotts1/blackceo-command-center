// FIX 27 proof-only config: mirrors vitest.config.ts alias/env, narrows include
// to the fix27 suite so the proof run is scope-local.
import './tests/setup/no-real-launchctl';
import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    isolate: true,
    include: ['tests/unit/fix27-deliverable-path-reject.test.ts'],
    env: { NODE_ENV: 'test' },
    testTimeout: 15000,
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, 'src') },
  },
});
