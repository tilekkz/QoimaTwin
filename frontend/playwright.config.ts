import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  // On CI failures also become GitHub annotations; the GPU-less Linux runner needs software WebGL.
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  use: { channel: 'chrome', headless: true, viewport: { width: 1366, height: 768 }, launchOptions: { args: process.env.CI ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] : [] } },
  webServer: process.env.QOIMA_TEST_BASE_URL ? undefined : { command: 'npm run preview', url: 'http://127.0.0.1:4173', reuseExistingServer: false },
});
