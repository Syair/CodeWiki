import { defineConfig, devices } from "@playwright/test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isolateE2eState } from "./e2e/profile.mjs";

/**
 * Browser-level protection for the reader (AUD-004). The unit suite is large and
 * green, and none of it would have noticed that the sidebar was unreachable
 * below `md`, that a route rendered no `h1`, or that a click-to-edit field could
 * not be operated by keyboard — those are properties of the assembled app.
 *
 * The server under test documents *this repository*: CodeWiki bootstraps its
 * target from `CODEWIKI_TARGET`, so the checked-in `.codewiki/` is the fixture.
 * That keeps the journeys honest (a real page forest, real citations) at the
 * cost of them having to stay content-agnostic — they address pages by role and
 * position, never by title.
 *
 * A dev server rather than a production build: the specs assert behaviour and
 * accessibility, not bundle output, and `next build` would triple the CI time
 * for this job. The build is already covered by the `dist` job.
 */
const PORT = Number(process.env.CODEWIKI_E2E_PORT ?? 3210);
// `localhost`, not `127.0.0.1`: Next's dev server only serves `/_next/*` to
// hosts in `allowedDevOrigins`, and localhost is the one it trusts by default.
// Reaching it by IP gets the HTML and none of the client bundle, so the page
// renders, never hydrates, and every interaction in this suite fails for a
// reason that has nothing to do with the app.
const BASE_URL = `http://localhost:${PORT}`;

// The web server and workers inherit one CodeWiki state directory. The OS
// home stays available for Git's ~/ paths and Playwright's browser cache.
if (process.env.TEST_WORKER_INDEX === undefined) {
  isolateE2eState(pathToFileURL(join(__dirname, "e2e", "profile-user.mjs")).href);
  process.env.CODEWIKI_TARGET = __dirname;
}

export default defineConfig({
  testDir: "./e2e",
  // The wiki is read off disk on every request, so first paint of a cold
  // route is not instant.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // Serial, everywhere. There is one dev server behind all of this and the
  // routes these journeys hit are the expensive ones — /wiki/plan inspects the
  // planning queue, the reader reads every page off disk. Run them concurrently and the failures are queueing, not defects.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: BASE_URL,
    // Only for the failures — a trace per run would be a lot of artefact for a
    // suite this small.
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  ],
  webServer: {
    // Same dev entry point as pnpm dev.
    command: `node scripts/dev.mjs --port ${PORT}`,
    // A TCP probe refuses an existing server without making a wiki request to it.
    port: PORT,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
