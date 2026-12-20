import { defineConfig } from '@playwright/test';
import { writeFileSync } from 'node:fs';

import { TEST_RELAYS } from './e2e/helpers/test-relays.js';
import { TEST_NOSTR_PRIVKEY } from './e2e/helpers/test-system-key.js';

// Worker bindings for `vite preview` of the E2E build (`vite build --mode e2e`).
// The Cloudflare Vite plugin reads `.dev.vars.<build mode>` before `.dev.vars`, so this
// gitignored, test-only file wins over a developer's own `.dev.vars`. Only secrets declared
// in cloudflare.config.ts reach the Worker; UNSAFE_ALLOW_PRIVATE_IPS is declared for the
// `e2e` mode only, so deployable builds can never carry it.
writeFileSync(
  '.dev.vars.e2e',
  `SYSTEM_NOSTR_PRIVKEY=${TEST_NOSTR_PRIVKEY}\nUNSAFE_ALLOW_PRIVATE_IPS=1\n`
);

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: process.env.CI ? 4 : 1,
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: 'http://localhost:4173',
    headless: true,
    locale: 'en-US',
    screenshot: 'only-on-failure',
    trace: 'on-first-retry'
  },
  webServer: {
    command: `VITE_DEFAULT_RELAYS='${JSON.stringify(TEST_RELAYS)}' pnpm run build:e2e && pnpm run preview:e2e`,
    port: 4173,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }]
});
