import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * `pnpm test` runs all three packages' tests. The agent's tests never touch
 * the real .data directory or a real model: every run gets a fresh temporary
 * data directory, and the settings that would reach a provider are blanked
 * (a key in your shell doesn't leak into a test).
 */
const dataDir = mkdtempSync(join(tmpdir(), 'openroom-test-'))

export default defineConfig({
  test: {
    // logs only from tests that fail
    silent: 'passed-only',
    projects: [
      {
        test: { name: 'shared', root: 'packages/shared', include: ['test/**/*.test.ts'] },
      },
      {
        test: {
          name: 'agent',
          root: 'apps/agent',
          include: ['test/**/*.test.ts'],
          testTimeout: 20_000,
          env: {
            NODE_ENV: 'test',
            OPENROOM_DATA_DIR: dataDir,
            ANTHROPIC_API_KEY: '',
            TEAM_PASSWORD: '',
            SESSION_SECRET: '',
            AGENT_TOKEN: '',
            RECALL_API_KEY: '',
            OPENROOM_TEAMMATE: 'on',
            SYNC_PORT: '4599',
          },
        },
      },
      {
        resolve: { alias: { '@': resolve(import.meta.dirname, 'apps/web/src') } },
        test: { name: 'web', root: 'apps/web', include: ['test/**/*.test.ts'] },
      },
    ],
  },
})
