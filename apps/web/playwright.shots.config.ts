import { defineConfig, devices } from "@playwright/test";

/** Takes the README's pictures from the built app, with the stand-in API's demo data. */
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.shots.ts",
  workers: 1,
  retries: 0,
  reporter: "list",
  use: { baseURL: "http://127.0.0.1:4174", colorScheme: "light" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } },
    },
    { name: "phone", use: { ...devices["Pixel 7"], deviceScaleFactor: 2 } },
  ],
  webServer: {
    command: "node e2e/server.mjs",
    env: { PORT: "4174", CROSSWISE_DEMO: "1" },
    url: "http://127.0.0.1:4174/api/health",
    reuseExistingServer: false,
  },
});
