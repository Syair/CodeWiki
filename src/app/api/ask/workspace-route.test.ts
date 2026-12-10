import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detect } from "@/lib/agents/detect";
import { resolveAgent } from "@/lib/agents/resolve";
import { PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace } from "@/lib/projects/workspaces";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { requireProjectAgent } from "@/lib/wiki/operations/project-agent";
import { WIKI_DIR, wikiPolicyPath } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";
import { POST } from "./route";

vi.mock("@/lib/agents/detect", () => ({ detect: vi.fn() }));
vi.mock("@/lib/agents/resolve", () => ({ resolveAgent: vi.fn() }));
vi.mock("@/lib/wiki/operations/project-agent", () => ({ requireProjectAgent: vi.fn() }));

const PROJECT_ID = "00000000000000000000000001";
const PAGE_ID = "00000000000000000000000002";
const PROSE = "Invoice approval requires a second reviewer.";
let root: string;
let wikiDir: string;
let project: Awaited<ReturnType<typeof addProject>>;
let workspaceId: string;

beforeEach(async () => {
  vi.resetAllMocks();
  root = await scratchDir("api-ask-");
  const home = join(root, "home");
  const path = join(root, "Billing");
  wikiDir = join(path, WIKI_DIR);
  await mkdir(home);
  await mkdir(wikiDir, { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
  vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  project = await addProject({ path });
  await writeFile(wikiPolicyPath(wikiDir), JSON.stringify({ project: { id: PROJECT_ID } }));
  await writeFile(join(wikiDir, "invoices.mdx"), joinPage({
    id: PAGE_ID, title: "Invoices", type: "flow",
    generated_at_sha: "0000000000000000000000000000000000000000", references: [],
  }, PROSE));
  const workspace = await createWorkspace({ name: "A", members: [path], location: join(root, "workspace") });
  workspaceId = workspace.id;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

const post = (body: unknown, header?: string, signal?: AbortSignal) => POST(new Request("http://localhost/api/ask", {
  method: "POST",
  body: JSON.stringify(body),
  headers: header ? { [PROJECT_ID_HEADER]: header } : undefined,
  signal,
}));

describe("POST /api/ask", () => {
  it("keeps both legacy and explicit project turns project-scoped with the selected model and quote check", async () => {
    const agent = createFakeAgent({
      respond: JSON.stringify({ answer: "Review is required", pages: [{ slug: "invoices" }],
        quotes: [{ slug: "invoices", quote: PROSE }] }),
    });
    vi.mocked(requireProjectAgent).mockResolvedValue({ ...agent, id: "codex", model: "selected", effort: "high" });
    const selection = { agentId: "codex", model: "selected", effort: "high" };
    const legacy = await post({ question: "Invoice", ...selection }, PROJECT_ID);
    const explicit = await post({ question: "Invoice", ...selection, scope: { kind: "project" } }, PROJECT_ID);
    expect(legacy.status).toBe(200);
    expect(explicit.status).toBe(200);
    const oldBody = await legacy.json();
    expect(oldBody).toMatchObject({
      status: "answered", pages: [{ slug: "invoices", id: PAGE_ID }], quotes: [{ verified: true }],
      agent: { id: "codex", model: "selected", effort: "high" },
    });
    expect(oldBody).not.toHaveProperty("scope");
    expect(await explicit.json()).toEqual({ ...oldBody, scope: { kind: "project" } });
    expect(requireProjectAgent).toHaveBeenCalledWith(expect.objectContaining({ cwd: project.path, wikiDir }), selection);
    expect(resolveAgent).not.toHaveBeenCalled();
  });

  it("uses the explicit Workspace scope independently of the tab's Project header", async () => {
    const agent = createFakeAgent({
      respond: JSON.stringify({ answer: "Review is required", pages: [{ projectId: PROJECT_ID, pageId: PAGE_ID }] }),
    });
    const bound = { ...agent, id: "deepseek", model: "chosen", effort: "none" };
    vi.mocked(detect).mockResolvedValue([]);
    vi.mocked(resolveAgent).mockResolvedValue({ ok: true, agent: bound });
    const scope = { kind: "workspace", workspaceId };
    const response = await post({ question: "Invoice", scope, agentId: "deepseek", model: "chosen", effort: "none" }, "bad-header");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      scope, status: "answered", pages: [{ projectId: PROJECT_ID, pageId: PAGE_ID,
        url: `/p/${PROJECT_ID}/wiki/invoices--${PAGE_ID}` }],
      agent: { id: "deepseek", model: "chosen", effort: "none" },
    });
    expect(requireProjectAgent).not.toHaveBeenCalled();
    expect(detect).toHaveBeenCalledWith("api");
    expect(resolveAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: "deepseek", model: "chosen", effort: "none" }));
  });

  it("refuses client filesystem targets, empty subsets, malformed authority and oversized JSON, and answers a foreign subset as a changed scope", async () => {
    const scope = { kind: "workspace", workspaceId };
    expect((await post({ question: "Invoice", scope: { ...scope, projectIds: [] } })).status).toBe(400);
    // A well-formed id that is no member's is a changed scope, not a malformed request.
    const foreign = await post({ question: "Invoice", scope: { ...scope, projectIds: [PAGE_ID] } });
    expect(foreign.status).toBe(200);
    expect(await foreign.json()).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect((await post({ question: "Invoice", scope: { ...scope, authority: "not-a-digest" } })).status).toBe(400);
    expect((await post({ question: "Invoice", scope, cwd: root })).status).toBe(400);
    expect((await post({ question: "Invoice", scope: { ...scope, wikiDir } })).status).toBe(400);
    expect((await post({ question: "x".repeat(800_000), scope })).status).toBe(413);
    expect(resolveAgent).not.toHaveBeenCalled();
    expect(requireProjectAgent).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"])("returns an unsupported result for %s without probing or binding it", async (agentId) => {
    const request = await post({ question: "Invoice", scope: { kind: "workspace", workspaceId }, agentId });
    expect(await request.json()).toMatchObject({ status: "failed", reason: "unsupported-agent" });
    expect(detect).not.toHaveBeenCalled();
    expect(resolveAgent).not.toHaveBeenCalled();
  });
});
