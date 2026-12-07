import { defineConfig, devices } from "@playwright/test";

/**
 * Layout-only browser harness. jsdom implements no layout, so the drawer's
 * width, grid and no-truncation contracts can only be checked in a real
 * browser. The demo runtime serves the production UI with mock data, so no
 * backend is required.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:60082",
    trace: "off",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "bunx vite --mode demo --host 127.0.0.1 --port 60082",
    url: "http://127.0.0.1:60082",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
