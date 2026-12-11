/**
 * The e2e profile's model endpoint (COD-312): a browser test can point an API
 * Agent at a local stub server with a fake key, so a run exercises the real
 * routes and runtime while no request leaves the machine and no real
 * credential is read.
 *
 * Honoured only by a development server whose user state is a disposable test
 * directory, and read from a file inside that directory. A production build
 * inlines `NODE_ENV`, so the whole branch and the file name compile away
 * (`scripts/model-endpoint-standalone.test.ts`, `scripts/cli-bundle.test.ts`).
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import type { AgentCatalogEntry } from "./catalog";

type Provider = NonNullable<AgentCatalogEntry["api"]>["provider"];

export type TestModelEndpoint = { baseUrl: string; apiKey: string };

/** The stub's endpoint for `provider`, or null outside an e2e development server. */
export async function testModelEndpoint(provider: Provider): Promise<TestModelEndpoint | null> {
  if (process.env.NODE_ENV !== "production") {
    const stateDir = process.env[TEST_STATE_DIR_ENV];
    if (stateDir) return readTestModelEndpoint(stateDir, provider);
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
