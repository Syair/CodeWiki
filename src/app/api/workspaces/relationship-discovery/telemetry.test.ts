import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AGENTS } from "@/lib/agents/catalog";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { getState } from "@/lib/wiki/planning/outline-state";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { POST as discard } from "./decision/route";
import { GET, POST } from "./route";

vi.mock("@/lib/agents/detect-cache", () => ({
  detectAgents: async () => {
    const entry = AGENTS.find(({ id }) => id === "deepseek")!;
    return [{
      ...entry, available: true, binary: null, path: null, version: null, invokeArgs: [],
      api: { ...entry.api!, credentialSource: "environment" },
    }];
  },
}));

it("meters a configured native run without adding to the member's Planning usage", async () => {
  const root = await scratchDir("discovery-telemetry-");
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  vi.stubEnv("DEEPSEEK_API_KEY", "fixture-key");
  let cleanup: (() => Promise<unknown>) | undefined;
  try {
    const projects = await Promise.all(["web", "api"].map(async (name, index) => {
      const cwd = join(root, name);
      const wiki = join(cwd, WIKI_DIR);
      await mkdir(wiki, { recursive: true });
      const project = await addProject({ path: cwd });
      await writeFile(wikiPolicyPath(wiki), JSON.stringify({ project: { id: String(index + 1).padStart(26, "0") } }));
      await writeFile(join(cwd, "source.js"), index ? 'app.get("/orders", read);' : 'fetch("/orders");');
      await writeFile(featureMapPath(wiki), serializeFeatureMap(testMap([{
        ...testFeature(name),
        evidence: [{ reference: { kind: "lines", path: "source.js", lines: [1, 1] }, capture: { state: "uncaptured" } }],
      }])));
      return project.path;
    }));
    const workspace = await createWorkspace({ name: "Shop", members: projects, location: join(root, "saved") });
    const url = `http://localhost/api/workspaces/relationship-discovery?id=${workspace.id}`;
    const fetchImpl = vi.fn(async () => Response.json({
      choices: [{ finish_reason: "stop", message: { content: '{"decisions":[]}' } }],
      usage: { prompt_tokens: 254, completion_tokens: 9 },
    }));
    vi.stubGlobal("fetch", fetchImpl);
    const read = async () => ((await (await GET(new Request(url))).json()).run);
    cleanup = async () => {
      const run = await read();
      if (run) await discard(new Request(url.replace("?id", "/decision?id"), {
        method: "POST", body: JSON.stringify({ action: "discard", runId: run.id }),
      }));
    };
    const response = await POST(new Request(url, { method: "POST", body: '{"agentId":"deepseek"}' }));
    expect(response.status).toBe(202);
    await vi.waitFor(async () => expect(await read()).toMatchObject({
      phase: "complete", usage: { requests: 1, calls: 1, providerInputTokens: 254, providerOutputTokens: 9 },
    }));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    for (const project of projects) expect(getState(project).tokenUsage.planning.calls).toBe(0);
  } finally {
    await cleanup?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
