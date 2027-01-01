import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60000,
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:8099',
    headless: true,
    launchOptions: { executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', args: ['--no-sandbox'] },
    viewport: { width: 1280, height: 860 },
  },
  webServer: {
    command: 'rm -rf /tmp/nexus-e2e && NEXUS_DEFAULT_CREDENTIALS=0 NEXUS_BIND=127.0.0.1 NEXUS_DATA_DIR=/tmp/nexus-e2e NEXUS_PORT=8099 NEXUS_LOG_SILENT=1 NEXUS_FAULT_INJECT=translate_down NEXUS_RATE_AUTH_PER_MIN=1000 NEXUS_RATE_PUBLIC_PER_MIN=5000 npx tsx src/server/main.ts server --foreground',
    url: 'http://127.0.0.1:8099/healthz',
    reuseExistingServer: false,
    timeout: 60000,
  },
});
