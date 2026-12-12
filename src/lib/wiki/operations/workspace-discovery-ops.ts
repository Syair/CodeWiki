import { randomBytes } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LOCAL_TOKEN_HEADER } from "../../../../bin/local-auth.mjs";
import { OperationError } from "@/lib/outcome";
import { readSaveLocation } from "@/lib/projects/workspace-location";
import { readBoundedText } from "@/lib/util/bounded-text";
import { userStateDir } from "@/lib/util/user-state";
import {
  DISCOVERY_AGENT_ROUTE, DiscoveryAgentRequest, DiscoveryAgentRun, discoveryProof,
  type DiscoveryAgentResult, type DiscoveryReadInput, type DiscoveryStartInput,
} from "@/lib/wiki/relationship-discovery/agent-contract";
import { discoveryScope } from "@/lib/wiki/relationship-discovery/agent-scope";
import { workspaceUrl } from "@/lib/wiki/workspace/workspace-url";

type Action = ({ action: "start" } & z.infer<typeof DiscoveryStartInput>)
  | ({ action: "read" } & z.infer<typeof DiscoveryReadInput>);

const serverInfo = z.object({
  url: z.string(),
  port: z.number().int().min(1).max(65535),
  localToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const unavailable = () => new OperationError(
  "not-found", "Start the local app with codewiki serve from a current build, then check the Workspace Map.",
);

async function localJson(file: string, maxBytes: number) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > maxBytes) throw new Error("Invalid local file.");
  return readFile(file, "utf8");
}

async function runningServer() {
  try {
    const raw = await localJson(join(userStateDir(), "server.json"), 64 * 1024);
    const entry = serverInfo.parse(JSON.parse(raw));
    if (entry.url === `http://localhost:${entry.port}`) return entry;
  } catch {
    // Never include server.json, raw network errors or credentials in a refusal.
  }
  throw unavailable();
}

async function reply(response: Response, max: number, signal: AbortSignal): Promise<unknown> {
  if (!response.body || !response.headers.get("content-type")?.startsWith("application/json")) {
    await response.body?.cancel();
    throw unavailable();
  }
  return JSON.parse(await readBoundedText(response.body, max, signal));
}

/** One invocation per operation. A dropped reply is never an excuse to start a second paid run. */
export async function workspaceDiscovery(
  location: string,
  action: Action,
  signal?: AbortSignal,
): Promise<DiscoveryAgentResult> {
  const selected = await readSaveLocation(location, file => localJson(file, 1024 * 1024));
  if (!selected.ok) throw new OperationError("not-found", "Select a readable Workspace save location.");
  const { definition } = selected;
  const request = DiscoveryAgentRequest.parse({
    ...action, workspaceId: definition.id, scope: await discoveryScope(location, definition),
  });
  const app = await runningServer();
  const endpoint = `http://127.0.0.1:${app.port}${DISCOVERY_AGENT_ROUTE}`;
  const timeout = AbortSignal.timeout(60_000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const options = { redirect: "error", signal: active, cache: "no-store" } as const;
  let sent = false;
  try {
    const challenge = randomBytes(32).toString("hex");
    const probe = await fetch(`${endpoint}?challenge=${challenge}`, options);
    const handshake = z.object({ proof: z.string() }).safeParse(await reply(probe, 1024, active));
    if (!probe.ok || !handshake.success || handshake.data.proof !== discoveryProof(app.localToken, challenge)) {
      throw unavailable();
    }
    sent = true;
    const response = await fetch(endpoint, {
      ...options, method: "POST",
      headers: { [LOCAL_TOKEN_HEADER]: app.localToken, "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 403) throw unavailable();
      if (response.status === 404) throw new OperationError("not-found", "The Workspace or Discovery Run is no longer available.");
      if (response.status === 409 || response.status === 423) {
        throw new OperationError("conflict", "Check the current Workspace, Agent settings and pending review in the app.");
      }
      throw new Error("Discovery refused.");
    }
    const parsed = z.object({ run: DiscoveryAgentRun }).safeParse(await reply(response, 2 * 1024 * 1024, active));
    if (!parsed.success) throw new Error("Invalid response.");
    const { run } = parsed.data;
    if (run.workspaceId !== definition.id ||
        (action.action === "read" ? run.id !== action.runId : run.agent.id !== action.agentId)) {
      throw new Error("Unexpected run.");
    }
    return { run, reviewUrl: app.url + workspaceUrl(definition.id, "map") };
  } catch (error) {
    if (error instanceof OperationError) throw error;
    if (!sent) throw unavailable();
    throw new OperationError("conflict", "Could not verify the Discovery Run. Check the Workspace Map before retrying.");
  }
}
