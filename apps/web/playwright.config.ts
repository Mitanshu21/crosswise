import { defineConfig, devices } from "@playwright/test";

/**
 * Real-browser checks of the built app at desktop and phone sizes: typing, keys, buttons and what
 * each screen shows. The API is a stand-in (e2e/server.mjs), so no model is called.
 */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://127.0.0.1:4173", trace: "retain-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    url: "http://127.0.0.1:4173/api/health",
    reuseExistingServer: false,
  },
});
