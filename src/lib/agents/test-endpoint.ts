/**
 * The e2e profile's model endpoint (COD-312): a browser test can point an API
 * Agent at a local stub server with a fake key, so a run exercises the real
 * routes and runtime while no request leaves the machine and no real
 * credential is read.
 *
 * Honoured only by the development server Playwright launches: the build
 * defines `__CODEWIKI_TEST_ENDPOINTS__` true for `next dev` alone and false for
 * `next build` and the CLI and MCP bundles, so the seam compiles away in every
 * package (`scripts/model-endpoint-standalone.test.ts`,
 * `scripts/cli-bundle.test.ts`). At run time it also needs the launcher's
 * `CODEWIKI_E2E=1` and a valid test state directory, which holds the file.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_STATE_DIR_ENV, userStateDir } from "@/lib/util/user-state";
import type { AgentCatalogEntry } from "./catalog";

declare const __CODEWIKI_TEST_ENDPOINTS__: boolean | undefined;

type Provider = NonNullable<AgentCatalogEntry["api"]>["provider"];

export type TestModelEndpoint = { baseUrl: string; apiKey: string };

/** Whether this process is an e2e development server, which may have a stub. */
export function testEndpointsEnabled(): boolean {
  // `typeof` first: a runner without the define, such as tsx, has no such global.
  if (typeof __CODEWIKI_TEST_ENDPOINTS__ !== "undefined" && __CODEWIKI_TEST_ENDPOINTS__) {
    return process.env.CODEWIKI_E2E === "1" && !!process.env[TEST_STATE_DIR_ENV] && process.env.NODE_ENV !== "production";
  }
  return false;
}

/** The stub's endpoint for `provider`, or null outside an e2e development server. */
export async function testModelEndpoint(provider: Provider): Promise<TestModelEndpoint | null> {
  // The flag is checked here as well, so a build drops the reader itself and not only the call.
  if (typeof __CODEWIKI_TEST_ENDPOINTS__ !== "undefined" && __CODEWIKI_TEST_ENDPOINTS__ && testEndpointsEnabled()) {
    // userStateDir() is the test directory here, and refuses one that is not fully qualified.
    return readTestModelEndpoint(userStateDir(), provider);
  }
  return null;
}

async function readTestModelEndpoint(stateDir: string, provider: Provider): Promise<TestModelEndpoint | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(stateDir, "test-model-endpoints.json"), "utf8"));
  } catch {
    return null;
  }
  const entry = (parsed as Record<string, { baseUrl?: unknown; apiKey?: unknown } | undefined> | null)?.[provider];
  if (typeof entry?.baseUrl !== "string" || typeof entry.apiKey !== "string") return null;
  // Only a loopback stub, and only a key that cannot be a provider's.
  let url: URL;
  try {
    url = new URL(entry.baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
  if (!/^codewiki-e2e-[\w-]+$/.test(entry.apiKey)) return null;
  return { baseUrl: entry.baseUrl, apiKey: entry.apiKey };
}
