import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

// Two copies of the server share one database, as they would in production.
// Requests can then really overlap, which one copy on its own would never allow.
const port = Number(process.env.WALLET_PORT ?? 4100);
const source = process.env.WALLET_SRC ?? 'src';
const database = join(tmpdir(), `wallet-${Date.now()}-${process.pid}.db`);
const server = (number: number) => ({
  command: `node ${source}/server.ts`,
  url: `http://127.0.0.1:${number}/health`,
  env: { PORT: String(number), DB_FILE: database },
  reuseExistingServer: false,
});

export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0, // a test that fails now and then is a problem to investigate, not to retry
  workers: 4,
  reporter: process.env.CI ? [['list'], ['github'], ['html', { open: 'never' }]] : 'list',
  webServer: [server(port), server(port + 1)],
});
