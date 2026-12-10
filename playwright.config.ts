import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

function globalGitConfig(profile: string): string {
  const { GIT_CONFIG_GLOBAL, HOME, HOMEDRIVE, HOMEPATH, XDG_CONFIG_HOME } = process.env;
  if (GIT_CONFIG_GLOBAL !== undefined) return GIT_CONFIG_GLOBAL;

  // Git for Windows can use HOMEDRIVE/HOMEPATH before USERPROFILE. Keep both
  // default global files in Git's normal order, at global scope (safe.directory).
  const windowsHome = process.platform === "win32" && HOMEDRIVE && HOMEPATH && `${HOMEDRIVE}${HOMEPATH}`;
  const gitHome = HOME || windowsHome || homedir();
  const xdgConfig = resolve(XDG_CONFIG_HOME || join(gitHome, ".config"), "git", "config");
  const homeConfig = resolve(gitHome, ".gitconfig");
  const config = join(profile, ".gitconfig");
  writeFileSync(config, `[include]\n\tpath = ${JSON.stringify(xdgConfig)}\n\tpath = ${JSON.stringify(homeConfig)}\n`);
  return config;
}

function serverEnv(): Record<string, string> {
  // Workers load this config too, but only the runner starts the web server.
  if (process.env.TEST_WORKER_INDEX !== undefined) return {};
  // Workspace lock paths add a SHA-256 key and a lease token under this root.
  const profile = mkdtempSync(resolve(tmpdir(), "cw-"));
  // The runner exits after Playwright stops the server, including on startup
  // failure. A global teardown runs too early and is skipped if startup fails.
  process.once("exit", () => rmSync(profile, { recursive: true, force: true, maxRetries: 4 }));
  return {
    HOME: profile, // os.homedir() on Ubuntu
    USERPROFILE: profile, // os.homedir() on Windows
    GIT_CONFIG_GLOBAL: globalGitConfig(profile),
    CODEWIKI_TARGET: __dirname,
  };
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
    // Same entry point as pnpm dev, without starting pnpm under the scratch home.
    command: `node scripts/dev.mjs --port ${PORT}`,
    // A TCP probe refuses an existing server without making a wiki request to it.
    port: PORT,
    reuseExistingServer: false,
    timeout: 180_000,
    env: serverEnv(),
  },
});
