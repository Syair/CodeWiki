import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import { createNativeAgent } from "@/lib/agents/runtime/native-agent";
import { addProject, removeProject } from "@/lib/projects/registry";
import * as workspaceLocation from "@/lib/projects/workspace-location";
import { createWorkspace, updateWorkspace } from "@/lib/projects/workspaces";
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { parseReaderUrl } from "@/lib/wiki/placement/reader-url";
import { resolvePageRequest } from "@/lib/wiki/reader/page-route";
import { routingMapPath, WIKI_DIR, wikiPolicyPath } from "@/lib/wiki/store/layout";
import * as impactSnapshot from "@/lib/wiki/workspace-impact/snapshot";
import * as workspaceMembers from "@/lib/wiki/workspace/members";
import { bindProjectCheckout } from "@/lib/wiki/workspace/project-checkouts";
import { resolveReaderScope } from "@/lib/wiki/workspace/reader-scope";
import { answer, callTools, createFakeAgent, createScriptedModel, type ScriptedTurn } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";
import { ASK_CHECKOUT_PARAM, readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { runWorkspaceAskTurn } from "./workspace-ask";
import { readWorkspaceAskRoster, resolveWorkspaceAskCitation } from "./workspace-ask-members";
import { readAskScope } from "./workspace-scope";
import type { WorkspaceAskScope } from "./workspace-contract";

const id = (serial: number) => String(serial).padStart(26, "0");
const PAGE_ID = id(42);
const API_PROSE = "Checkout holds the order until the invoice is approved.";
const WEB_PROSE = "Checkout displays the invoice approval status to the customer.";
const { ImpactSnapshot } = impactSnapshot;
let root: string;

beforeEach(async () => {
  root = await scratchDir("workspace-ask-");
  const home = join(root, "home");
  await mkdir(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
  vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

async function writePage(wikiDir: string, slug: string, text: string, serial = 42) {
  await writeFile(join(wikiDir, `${slug}.mdx`), joinPage({
    id: id(serial), title: "Checkout flow", type: "flow",
    generated_at_sha: "0000000000000000000000000000000000000000", references: [],
  }, text));
}

async function checkout(name: string, serial: number, text?: string) {
  const path = join(root, name);
  const wikiDir = join(path, WIKI_DIR);
  const projectId = parseProjectId(id(serial))!;
  await mkdir(wikiDir, { recursive: true });
  await addProject({ path, name });
  await writeFile(wikiPolicyPath(wikiDir), JSON.stringify({ project: { id: projectId } }));
  if (text) await writePage(wikiDir, "checkout-flow", text);
  return { path, wikiDir, projectId, ref: { projectId, pageId: PAGE_ID } };
}

async function fixture(extra: string[] = []) {
  const api = await checkout("API", 1, API_PROSE);
  const web = await checkout("Web", 2, WEB_PROSE);
  const workspace = await createWorkspace({
    name: "Checkout", location: join(root, "workspace"), members: [web.path, api.path, ...extra],
  });
  return { api, web, scope: { kind: "workspace", workspaceId: workspace.id } satisfies WorkspaceAskScope };
}

function scripted(...turns: ScriptedTurn[]) {
  const model = createScriptedModel(turns);
  const createExecutor = vi.fn(() => { throw new Error("Repository tools must never be created"); });
  const agent = createNativeAgent({
    id: "fake-api", adapter: model, effort: "none",
    repositoryTools: { definitions: [], createExecutor, observe: vi.fn() },
  });
  return { agent, model, createExecutor };
}

function reply(pages: unknown[], quotes: unknown[] = [], text = "Checkout waits for approval and shows its status.") {
  return JSON.stringify({ answer: text, pages, quotes });
}

describe("Workspace Ask grounding", () => {
  it("grounds a cross-member answer and opens identical page ids and slugs in their owning projects", async () => {
    const { api, web, scope } = await fixture();
    const { agent, model, createExecutor } = scripted(
      (request) => {
        expect(request.tools?.map((d) => d.function.name)).toEqual(["search_wiki", "get_page"]);
        expect(request.tools?.every((d) => d.function.parameters.type === "object")).toBe(true);
        const messages = JSON.stringify(request.messages);
        expect(messages).toContain(API_PROSE);
        expect(messages).toContain(WEB_PROSE);
        return callTools({
          id: "read", name: "get_page", arguments: JSON.stringify({ projectId: web.projectId, slug: "checkout-flow" }),
        });
      },
      (request) => {
        const tool = request.messages.at(-1);
        expect(tool).toMatchObject({ role: "tool" });
        expect(JSON.stringify(tool)).toContain(WEB_PROSE);
        expect(JSON.stringify(tool)).not.toContain(API_PROSE);
        return answer(reply([api.ref, web.ref], [
          { ...api.ref, quote: API_PROSE },
          { ...web.ref, quote: WEB_PROSE },
          { ...web.ref, quote: API_PROSE },
        ]));
      },
    );
    const result = await runWorkspaceAskTurn({
      agent, scope, question: "Checkout",
      context: { projectId: api.projectId, featureId: id(24), label: "Invoice approval" },
    });
    expect(createExecutor).not.toHaveBeenCalled();
    expect(model.requests).toHaveLength(2);
    expect(result).toMatchObject({
      status: "answered", agent: { model: "scripted-model", effort: "none" },
      coverage: { toolCalls: 1, requests: 2, partial: false },
      pages: [api.ref, web.ref],
      quotes: [{ verified: true }, { verified: true }, { verified: false }],
    });
    if (result.status !== "answered") throw new Error(JSON.stringify(result));
    for (const [member, page, prose] of [[api, result.pages[0], API_PROSE], [web, result.pages[1], WEB_PROSE]] as const) {
      await expect(readFile(routingMapPath(member.wikiDir))).rejects.toMatchObject({ code: "ENOENT" });
      expect(parseReaderUrl(page.url)).toMatchObject({
        kind: "canonical", projectId: member.projectId, target: { kind: "page", pageId: PAGE_ID },
      });
      const reader = await resolveReaderScope(member.projectId);
      expect(reader).toMatchObject({ kind: "served", target: { cwd: resolve(member.path) } });
      if (reader.kind !== "served") throw new Error("Reader scope should serve");
      const target = await resolvePageRequest(page.url.split("/").at(-1)!, reader.target.wikiDir);
      expect(target?.page.source).toContain(prose);
    }
  });

  it("refuses forged references and limits tools and transcript to the explicit subset", async () => {
    const { api, web, scope } = await fixture();
    const agent = createFakeAgent({
      respond: (prompt) => {
        expect(prompt).toContain("Prior question");
        expect(prompt).not.toContain("Older answer prose");
        expect(prompt).not.toContain(web.projectId);
        return reply([api.ref, web.ref, { ...api.ref, pageId: id(8) }], [{ ...web.ref, quote: WEB_PROSE }]);
      },
    });
    const invoke = agent.invoke;
    const guarded: Agent = { ...agent, async invoke(prompt, opts) {
      for (const [name, args] of [
        ["get_page", { ...web.ref }], ["get_page", { projectId: api.projectId, slug: "../source" }],
        ["search_wiki", { query: "Checkout", projectId: web.projectId }],
        ["get_source", { path: join(root, "source.ts") }], ["save_page", {}],
      ] as const) {
        expect(JSON.parse(await opts.toolset!.execute(name, JSON.stringify(args)))).toHaveProperty("error");
      }
      return invoke(prompt, opts);
    } };
    const result = await runWorkspaceAskTurn({
      scope: { ...scope, projectIds: [api.projectId] }, question: "Checkout", agent: guarded,
      transcript: [{ question: "Prior question", answer: "Older answer prose", pages: [api.ref, web.ref] }],
    });
    expect(result).toMatchObject({
      status: "answered", pages: [api.ref], quotes: [], coverage: { discardedReferences: 3, partial: true },
    });
    expect(agent.calls[0].opts.repositoryAccess).toEqual({ mode: "none" });
    expect(agent.calls[0].opts.toolset?.cli).toBeUndefined();
  });

  it("returns scope-changed for a selected project that left the Workspace, before any Agent call", async () => {
    const { web, api, scope } = await fixture();
    await updateWorkspace(scope.workspaceId, { members: [api.path] });
    const agent = createFakeAgent({ respond: reply([web.ref]) });
    const result = await runWorkspaceAskTurn({
      scope: { ...scope, projectIds: [web.projectId] }, question: "Checkout", agent,
    });
    expect(result).toMatchObject({ status: "failed", reason: "scope-changed", authority: null });
    expect(agent.calls).toHaveLength(0);
  });

  it("refuses a follow-up asked under a member list that changed since its last answer (COD-305 review)", async () => {
    const { api, web, scope } = await fixture();
    const agent = createFakeAgent({ respond: reply([api.ref, web.ref]) });
    const first = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    if (first.status !== "answered" || !first.authority) throw new Error(JSON.stringify(first));
    // The same members again: the follow-up is answered with its transcript.
    const same = await runWorkspaceAskTurn({
      scope: { ...scope, authority: first.authority }, question: "Checkout again?", agent,
      transcript: [{ question: "Prior question", pages: [api.ref] }],
    });
    expect(same).toMatchObject({ status: "answered", authority: first.authority });
    expect(agent.calls[1].prompt).toContain("Prior question");

    // Another tab changes the members from {API, Web} to {Web, Other}.
    const other = await checkout("Other", 6, "Checkout in another member.");
    await updateWorkspace(scope.workspaceId, { members: [web.path, other.path] });
    const stale = await runWorkspaceAskTurn({
      scope: { ...scope, authority: first.authority }, question: "Checkout follow-up?", agent,
      transcript: [{ question: "Prior question", pages: [api.ref] }],
    });
    expect(stale).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(stale.authority).not.toBe(first.authority);
    // Refused before its transcript reached an Agent.
    expect(agent.calls).toHaveLength(2);
  });

  it("ties each citation to the member that holds it, and refuses a follow-up after a shared Project id is rebound (COD-305 review)", async () => {
    const twin = await checkout("Twin", 2, "Checkout in the twin checkout.");
    const { web, scope } = await fixture([twin.path]);
    await bindProjectCheckout(web.projectId, web.path);
    const agent = createFakeAgent({ respond: reply([web.ref]) });
    const first = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    if (first.status !== "answered" || !first.authority) throw new Error(JSON.stringify(first));
    // Two members hold the id; the citation names the one it was read from.
    const holders = first.coverage.members.filter((member) => member.projectId === web.projectId);
    expect(holders.map(({ name, search }) => [name, search])).toEqual(
      expect.arrayContaining([["Web", "matched"], ["Twin", "unavailable"]]),
    );
    expect(first.pages[0]!.memberId).toBe(holders.find(({ name }) => name === "Web")!.memberId);

    await bindProjectCheckout(web.projectId, twin.path);
    const rebound = await runWorkspaceAskTurn({
      scope: { ...scope, authority: first.authority }, question: "Checkout follow-up?", agent,
      transcript: [{ question: "Prior question", pages: [web.ref] }],
    });
    expect(rebound).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(agent.calls).toHaveLength(1);
  });

  it("refuses a first turn whose roster authority predates a rebinding of a shared Project id (COD-305 re-review)", async () => {
    const twin = await checkout("Twin", 2, "Checkout in the twin checkout.");
    const { web, scope } = await fixture([twin.path]);
    await bindProjectCheckout(web.projectId, web.path);
    // The shell's roster: one digest for every subset.
    const roster = (await readAskScope(scope, AbortSignal.timeout(10_000))).authority;
    expect((await readAskScope({ ...scope, projectIds: [web.projectId] }, AbortSignal.timeout(10_000))).authority).toBe(roster);
    const agent = createFakeAgent({ respond: reply([web.ref]) });
    const subset = { ...scope, projectIds: [web.projectId], authority: roster };
    expect(await runWorkspaceAskTurn({ scope: subset, question: "Checkout", agent })).toMatchObject({
      status: "answered", authority: roster,
    });

    // Rebound to the copy before the stale tab's first question in a new conversation.
    await bindProjectCheckout(web.projectId, twin.path);
    const rebound = await runWorkspaceAskTurn({ scope: subset, question: "Checkout", agent });
    expect(rebound).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(agent.calls).toHaveLength(1);
  });

  it("follows a citation with the token of the checkout it checked, which a rebinding no longer matches (COD-305 re-review)", async () => {
    const twin = await checkout("Twin", 2, "Checkout in the twin checkout.");
    const { web, scope } = await fixture([twin.path]);
    await bindProjectCheckout(web.projectId, web.path);
    const { members } = await readAskScope(scope, AbortSignal.timeout(10_000));
    const owner = members.find(({ info }) => info.name === "Web")!.info.memberId;
    const copy = members.find(({ info }) => info.name === "Twin")!.info.memberId;
    // The citation as an answer grounds it: its owner, id, address and the token of the checkout read.
    const answered = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: createFakeAgent({ respond: reply([web.ref]) }) });
    if (answered.status !== "answered") throw new Error(JSON.stringify(answered));
    const cited = answered.pages[0]!;
    expect(cited.memberId).toBe(owner);
    const url = cited.url;
    const saved = cited.checkout;
    const opened = await resolveWorkspaceAskCitation(scope.workspaceId, { memberId: owner, projectId: web.projectId, url, checkout: saved });
    if (opened.kind !== "open") throw new Error(JSON.stringify(opened));
    const sent = new URL(opened.url, "http://localhost");
    expect(sent.pathname).toBe(url);
    const token = sent.searchParams.get(ASK_CHECKOUT_PARAM)!;
    // Opaque: no path of either checkout in the address.
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(opened.url).not.toContain(encodeURIComponent(web.path));
    // The reader serving the id now reads that very checkout.
    const served = async () => {
      const reader = await resolveReaderScope(web.projectId);
      if (reader.kind !== "served") throw new Error(reader.kind);
      return readCheckoutToken(web.projectId, reader.target);
    };
    expect(await served()).toBe(token);
    expect(token).toBe(saved);
    // The copy's citation under the same id is refused at the citation step.
    expect(await resolveWorkspaceAskCitation(scope.workspaceId, { memberId: copy, projectId: web.projectId, url, checkout: saved }))
      .toMatchObject({ kind: "refused", reason: expect.stringContaining("would open another checkout") });

    // Rebound between the citation step and the Page request: the reader's checkout no longer matches.
    await bindProjectCheckout(web.projectId, twin.path);
    expect(await served()).not.toBe(token);
    expect(await resolveWorkspaceAskCitation(scope.workspaceId, { memberId: owner, projectId: web.projectId, url, checkout: saved }))
      .toMatchObject({ kind: "refused" });
    // Only a Page address under the cited id is followed.
    for (const other of ["https://example.com/", `/p/${web.projectId}/wiki/features`, `/p/${id(9)}/wiki/checkout-flow--${PAGE_ID}`]) {
      expect(await resolveWorkspaceAskCitation(scope.workspaceId, { memberId: owner, projectId: web.projectId, url: other, checkout: saved }))
        .toMatchObject({ kind: "refused" });
    }
  });

  it("refuses an old citation after another checkout takes the member's place at its path (COD-305 third review)", async () => {
    const { web, scope } = await fixture();
    const answered = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: createFakeAgent({ respond: reply([web.ref]) }) });
    if (answered.status !== "answered") throw new Error(JSON.stringify(answered));
    const cited = answered.pages.find(({ projectId }) => projectId === web.projectId)!;
    const citation = { memberId: cited.memberId, projectId: cited.projectId, url: cited.url, checkout: cited.checkout };
    expect(await resolveWorkspaceAskCitation(scope.workspaceId, citation)).toMatchObject({ kind: "open" });

    // Web is removed and a copy registered at its former path, with its Project id and Page id.
    await removeProject(web.path);
    await rename(web.path, join(root, "Web-before"));
    await mkdir(web.wikiDir, { recursive: true });
    await writeFile(wikiPolicyPath(web.wikiDir), JSON.stringify({ project: { id: web.projectId } }));
    await writePage(web.wikiDir, "checkout-flow", "Checkout in the replacement checkout.");
    await addProject({ path: web.path, name: "Web" });
    // The member id comes from the path, so the copy is the same member: only the token tells them apart.
    const { members } = await readAskScope(scope, AbortSignal.timeout(10_000));
    expect(members.find(({ info }) => info.memberId === cited.memberId)?.wiki?.projectId).toBe(web.projectId);
    expect(await resolveWorkspaceAskCitation(scope.workspaceId, citation)).toMatchObject({
      kind: "refused", reason: expect.stringContaining("another checkout or wiki than the one this answer read"),
    });
  });

  it("builds the shell's roster and its authority from one read, so a rebinding during it never runs an Agent on the other checkout (COD-305 third review)", async () => {
    const twin = await checkout("Twin", 2, "Checkout in the twin checkout.");
    const { web, scope } = await fixture([twin.path]);
    await bindProjectCheckout(web.projectId, web.path);
    const workspace = { id: scope.workspaceId, members: (await readAskScope(scope, AbortSignal.timeout(10_000))).members.map(({ identity }) => identity) };
    // The binding moves to the copy while the shell is reading its roster, after the openings were read.
    let rebound = false;
    const accessMember = workspaceMembers.accessMember;
    const spy = vi.spyOn(workspaceMembers, "accessMember").mockImplementation(async (member, signal) => {
      if (!rebound) {
        rebound = true;
        await bindProjectCheckout(web.projectId, twin.path);
      }
      return accessMember(member, signal);
    });
    const roster = await readWorkspaceAskRoster(workspace);
    spy.mockRestore();
    expect(rebound).toBe(true);
    expect(roster.authority).toMatch(/^[0-9a-f]{64}$/);
    // The roster labels Web as the id's checkout, and its authority is of that same read.
    const labelled = roster.members.find(({ name }) => name === "Web")!;
    expect(labelled.projectId).toBe(web.projectId);
    expect(roster.members.find(({ name }) => name === "Twin")!.projectId).toBeNull();
    const agent = createFakeAgent({ respond: reply([web.ref]) });
    const turn = await runWorkspaceAskTurn({
      scope: { ...scope, projectIds: [web.projectId], authority: roster.authority! }, question: "Checkout", agent,
    });
    // The Web-labelled question is refused before any Agent sees the copy's evidence.
    expect(turn).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(agent.calls).toHaveLength(0);
  });

  it("opens a Feature of the member through the same exact-checkout step, and nothing but a Page or Feature (COD-309)", async () => {
    const { web, scope } = await fixture();
    const answered = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: createFakeAgent({ respond: reply([web.ref]) }) });
    if (answered.status !== "answered") throw new Error(JSON.stringify(answered));
    const { memberId, checkout: token } = answered.pages[0]!;
    const feature = `/p/${web.projectId}/wiki/features/check-out--${id(77)}`;
    const opened = await resolveWorkspaceAskCitation(scope.workspaceId, { memberId, projectId: web.projectId, url: feature, checkout: token });
    expect(opened).toMatchObject({ kind: "open" });
    if (opened.kind === "open") expect(new URL(opened.url, "http://localhost").pathname).toBe(feature);
    for (const other of [
      `/p/${web.projectId}/wiki/features`, `/p/${web.projectId}/wiki/coverage`,
      `/p/${web.projectId}/wiki/legacy-page`, `/p/${web.projectId}/wiki/page--${PAGE_ID}/chart/start`,
      feature + "?checkout=other", feature + "?h=other", feature + "#fragment",
    ]) {
      expect(await resolveWorkspaceAskCitation(scope.workspaceId, { memberId, projectId: web.projectId, url: other, checkout: token }))
        .toMatchObject({ kind: "refused" });
    }
  });

  it("keeps missing wikis, former registrations, partial read failures, and no matches visible beside useful evidence", async () => {
    const missing = await checkout("Missing", 3);
    const removed = await checkout("Unregistered", 4);
    const empty = await checkout("Empty", 5, "The network warmup schedules a periodic heartbeat.");
    const { api, web, scope } = await fixture([missing.path, removed.path, empty.path]);
    await removeProject(removed.path);
    await rename(missing.wikiDir, join(root, "hidden"));
    await mkdir(join(api.wikiDir, "broken.mdx"));
    const result = await runWorkspaceAskTurn({
      scope, question: "Checkout", agent: createFakeAgent({ respond: reply([api.ref, web.ref]) }),
    });
    expect(result).toMatchObject({
      status: "answered", pages: [web.ref], coverage: { partial: true, members: expect.arrayContaining([
        expect.objectContaining({ name: "Missing", search: "unavailable", gaps: ["wiki-missing"] }),
        expect.objectContaining({ name: expect.stringMatching(/^unregistered$/i), search: "unavailable", gaps: ["not-registered"] }),
        expect.objectContaining({ name: "Empty", search: "no-matches", gaps: [] }),
        expect.objectContaining({ name: "API", search: "matched", pagesRead: 1,
          gaps: ["page-read-failure", "canonical-page-unverified"] }),
        expect.objectContaining({ name: "Web", search: "matched", gaps: [] }),
      ]) },
    });
  });

  it("withholds an ambiguous checkout and honors a binding only for the member it opens", async () => {
    const { api, web, scope } = await fixture();
    const copy = await checkout("Copy outside the Workspace", 2, "Checkout holds private copy data.");
    const agent = createFakeAgent({ respond: reply([api.ref, web.ref]) });
    const ambiguous = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(ambiguous).toMatchObject({
      status: "answered", pages: [api.ref], coverage: { members: expect.arrayContaining([
        expect.objectContaining({ projectId: web.projectId, search: "unavailable", gaps: ["ambiguous-checkout"] }),
      ]) },
    });
    await bindProjectCheckout(web.projectId, copy.path);
    const elsewhere = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(elsewhere).toMatchObject({ status: "answered", pages: [api.ref],
      coverage: { members: expect.arrayContaining([expect.objectContaining({ gaps: ["opens-elsewhere"] })]) } });
    await bindProjectCheckout(web.projectId, web.path);
    const bound = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(bound).toMatchObject({ status: "answered", pages: [api.ref, web.ref] });
    expect(agent.calls.map(({ prompt }) => prompt).join("\n")).not.toContain("private copy data");
  });

  it("withholds all answer prose if even an uncited evidence owner leaves during synthesis", async () => {
    const { api, web, scope } = await fixture();
    const { agent } = scripted(async () => {
      await updateWorkspace(scope.workspaceId, { members: [api.path] });
      return answer(reply([api.ref], [], WEB_PROSE));
    });
    const result = await runWorkspaceAskTurn({
      scope: { ...scope, projectIds: [api.projectId, web.projectId] }, question: "Checkout", agent,
    });
    expect(result).toMatchObject({
      status: "failed", reason: "scope-changed",
      coverage: { members: expect.arrayContaining([
        expect.objectContaining({ projectId: web.projectId, search: "unavailable", gaps: ["removed"] }),
      ]) },
    });
    expect(JSON.stringify(result)).not.toContain(WEB_PROSE);
  });

  it("withholds citations if the Page bytes or serving checkout change during the turn", async () => {
    const { api, web, scope } = await fixture();
    const changedPage = scripted(async () => {
      await writePage(api.wikiDir, "checkout-flow", "Checkout changed.");
      return answer(reply([api.ref]));
    });
    const first = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: changedPage.agent });
    expect(first).toMatchObject({ status: "failed", reason: "scope-changed" });
    const copy = await checkout("Copy", 2, WEB_PROSE);
    await bindProjectCheckout(web.projectId, web.path);
    const changedCheckout = scripted(async () => {
      await bindProjectCheckout(web.projectId, copy.path);
      return answer(reply([web.ref]));
    });
    const second = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: changedCheckout.agent });
    expect(second).toMatchObject({ status: "failed", reason: "scope-changed" });
  });

  it("withholds the answer when a cited project is unregistered during final checkout verification", async () => {
    const { api, web, scope } = await fixture();
    let checkingAnswer = false;
    let unregistered = false;
    const readDir = workspaceLocation.readSaveDirectory;
    vi.spyOn(workspaceLocation, "readSaveDirectory").mockImplementation(async (path) => {
      if (checkingAnswer && !unregistered && path === web.wikiDir) {
        unregistered = true;
        await removeProject(api.path);
      }
      return readDir(path);
    });
    const { agent } = scripted(() => {
      checkingAnswer = true;
      return answer(reply([api.ref], [{ ...api.ref, quote: API_PROSE }], API_PROSE));
    });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(unregistered).toBe(true);
    expect(await resolveReaderScope(api.projectId)).toMatchObject({ kind: "unknown" });
    expect(result).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(JSON.stringify(result)).not.toContain(API_PROSE);
  });

  it("withholds the answer when a binding changes after final checkout openings were resolved", async () => {
    const { web, scope } = await fixture();
    const twin = await checkout("Twin", 2, WEB_PROSE);
    await bindProjectCheckout(web.projectId, web.path);
    let checkingAnswer = false;
    let rebound = false;
    const accessMember = workspaceMembers.accessMember;
    vi.spyOn(workspaceMembers, "accessMember").mockImplementation(async (member, signal) => {
      if (checkingAnswer && !rebound) {
        rebound = true;
        await bindProjectCheckout(web.projectId, twin.path);
      }
      return accessMember(member, signal);
    });
    const { agent } = scripted(() => {
      checkingAnswer = true;
      return answer(reply([web.ref], [], WEB_PROSE));
    });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(rebound).toBe(true);
    expect(await resolveReaderScope(web.projectId)).toMatchObject({ kind: "served", target: { cwd: twin.path } });
    expect(result).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(JSON.stringify(result)).not.toContain(WEB_PROSE);
  });

  it("withholds the answer when a cited project is unregistered during the binding reread", async () => {
    const { api, web, scope } = await fixture();
    await checkout("Web twin", 2, WEB_PROSE);
    await bindProjectCheckout(web.projectId, web.path);
    let checkingAnswer = false;
    let bindingReads = 0;
    let registryReads = 0;
    const readExact = impactSnapshot.readExact;
    vi.spyOn(impactSnapshot, "readExact").mockImplementation(async (...args) => {
      const file = await readExact(...args);
      if (checkingAnswer && args[1] === "config.json") registryReads++;
      if (checkingAnswer && args[1] === "project-state.json" && ++bindingReads === 2) {
        await removeProject(api.path);
      }
      return file;
    });
    const { agent } = scripted(() => {
      checkingAnswer = true;
      return answer(reply([api.ref], [{ ...api.ref, quote: API_PROSE }], API_PROSE));
    });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(bindingReads).toBeGreaterThanOrEqual(2);
    // Resolution, two confirmation passes and one retry against the original hash.
    expect(registryReads).toBe(4);
    expect(await resolveReaderScope(api.projectId)).toMatchObject({ kind: "unknown" });
    expect(result).toMatchObject({ status: "failed", reason: "scope-changed" });
    expect(JSON.stringify(result)).not.toContain(API_PROSE);
  });

  it.each(["inserted", "updated"] as const)(
    "drops a citation when an earlier duplicate is %s during the scope recheck",
    async (change) => {
      const { api, web, scope } = await fixture();
      await rename(join(api.wikiDir, "checkout-flow.mdx"), join(api.wikiDir, "z-short.mdx"));
      const competitor = change === "inserted" ? "a-oversized" : "a-existing";
      if (change === "updated") await writePage(api.wikiDir, competitor, "A different topic.", 13);
      let checkingAnswer = false;
      let addedDuplicate = false;
      const accessMember = workspaceMembers.accessMember;
      vi.spyOn(workspaceMembers, "accessMember").mockImplementation(async (member, signal) => {
        if (checkingAnswer && !addedDuplicate) {
          addedDuplicate = true;
          const prose = change === "inserted" ? API_PROSE + " extra".repeat(12_000) : "Duplicate id.";
          await writePage(api.wikiDir, competitor, prose);
        }
        return accessMember(member, signal);
      });
      const { agent } = scripted(() => {
        checkingAnswer = true;
        return answer(reply([api.ref, web.ref], [
          { ...api.ref, quote: API_PROSE }, { ...web.ref, quote: WEB_PROSE },
        ]));
      });
      const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
      expect(addedDuplicate).toBe(true);
      const opened = await resolvePageRequest(`checkout-flow--${PAGE_ID}`, api.wikiDir);
      expect(opened?.page.slug).toBe(competitor);
      expect(result).toMatchObject({
        status: "answered", pages: [web.ref], quotes: [{ page: web.ref, verified: true }],
        coverage: { discardedReferences: 2, partial: true, members: expect.arrayContaining([
          expect.objectContaining({ projectId: api.projectId, gaps: ["canonical-page-unverified"] }),
        ]) },
      });
    },
  );

  it("drops a short Page's citation when an oversized earlier Page can own its canonical id", async () => {
    const { api, web, scope } = await fixture();
    await rename(join(api.wikiDir, "checkout-flow.mdx"), join(api.wikiDir, "z-short.mdx"));
    await writePage(api.wikiDir, "a-oversized", API_PROSE + " extra".repeat(12_000));
    const result = await runWorkspaceAskTurn({
      scope, question: "Checkout", agent: createFakeAgent({
        respond: reply([api.ref, web.ref], [{ ...api.ref, quote: API_PROSE }, { ...web.ref, quote: WEB_PROSE }]),
      }),
    });
    await expect(readFile(routingMapPath(api.wikiDir))).rejects.toMatchObject({ code: "ENOENT" });
    const opened = await resolvePageRequest(`checkout-flow--${PAGE_ID}`, api.wikiDir);
    expect(opened?.page.slug).toBe("a-oversized");
    expect(result).toMatchObject({
      status: "answered", pages: [web.ref], quotes: [{ page: web.ref, verified: true }],
      coverage: { discardedReferences: 2, partial: true },
    });
  });
});

describe("Workspace Ask limits and boundaries", () => {
  it("never sends bytes from a replacement directory placed at a pinned wiki path", async () => {
    const { api, web, scope } = await fixture();
    const wikiPath = (await workspaceLocation.readSaveDirectory(api.wikiDir)).path;
    const backup = join(root, "original-wiki");
    const replacement = join(root, "replacement-wiki");
    const replacementProse = "Checkout replacement directory sentinel.";
    await mkdir(replacement);
    await writePage(replacement, "checkout-flow", replacementProse);
    let swapped = false;
    const list = ImpactSnapshot.prototype.list;
    vi.spyOn(ImpactSnapshot.prototype, "list").mockImplementation(async function (this: impactSnapshot.ImpactSnapshot, ...args) {
      const result = await list.apply(this, args);
      if (!swapped && this.root === wikiPath) {
        swapped = true;
        await rename(wikiPath, backup);
        await rename(replacement, wikiPath);
      }
      return result;
    });
    const fake = createFakeAgent({ respond: (prompt) => reply(
      [web.ref], [], prompt.includes(replacementProse) ? replacementProse : WEB_PROSE,
    ) });
    const agent: Agent = { ...fake, async invoke(prompt, opts) {
      expect(swapped).toBe(true);
      await rename(wikiPath, replacement);
      await rename(backup, wikiPath);
      return fake.invoke(prompt, opts);
    } };
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(result).toMatchObject({ status: "answered", answer: WEB_PROSE, pages: [web.ref] });
    expect(fake.calls[0].prompt).not.toContain(replacementProse);
  });

  it("reports blocked canonical checkout verification when an unrelated policy exceeds its read cap", async () => {
    const { api, web, scope } = await fixture();
    const unrelated = await checkout("Unrelated", 3);
    await writeFile(wikiPolicyPath(unrelated.wikiDir), JSON.stringify({
      project: { id: unrelated.projectId }, annotation: "x".repeat(32 * 1024),
    }));
    for (const id of [api.projectId, web.projectId]) {
      expect(await resolveReaderScope(id)).toMatchObject({ kind: "served" });
    }
    const agent = createFakeAgent({ respond: reply([api.ref, web.ref]) });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(result).toMatchObject({
      status: "failed", reason: "scope-unavailable", coverage: { members: [
        expect.objectContaining({ projectId: api.projectId, gaps: ["canonical-checkout-unverified"] }),
        expect.objectContaining({ projectId: web.projectId, gaps: ["canonical-checkout-unverified"] }),
      ] },
    });
    expect(agent.calls).toHaveLength(0);
  });
  it.each(["mcp", null] as const)("does not invoke a CLI Agent with tool channel %s", async (toolChannel) => {
    const { scope } = await fixture();
    const agent = createFakeAgent({ toolChannel, respond: "unused" });
    expect(await runWorkspaceAskTurn({ scope, question: "Checkout", agent })).toMatchObject({
      status: "failed", reason: "unsupported-agent",
    });
    expect(agent.calls).toHaveLength(0);
  });

  it("does not invoke an Agent for empty evidence and does not follow a wiki Page symlink to source", async () => {
    const { api, scope } = await fixture();
    const source = join(api.path, "secret.mdx");
    await writePage(api.path, "secret", "ForbiddenSecret");
    await symlink(source, join(api.wikiDir, "secret.mdx"), "file");
    const agent = createFakeAgent({ respond: "unused" });
    const result = await runWorkspaceAskTurn({ scope, question: "ForbiddenSecret", agent });
    expect(result).toMatchObject({
      status: "insufficient-evidence", coverage: { members: expect.arrayContaining([
        expect.objectContaining({ name: "API", search: "no-matches", gaps: ["page-read-failure"] }),
      ]) },
    });
    expect(agent.calls).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("ForbiddenSecret");
  });

  it("shares the file, directory-entry, and payload caps across members", async () => {
    const { api, web, scope } = await fixture();
    await writePage(api.wikiDir, "later", "Checkout has another implementation.", 96);
    await writePage(web.wikiDir, "later", "Checkout has an alternate display.", 97);
    const agent = createFakeAgent({ respond: reply([api.ref, web.ref]) });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent, limits: { scanFiles: 2 } });
    expect(result).toMatchObject({
      status: "answered", pages: [api.ref, web.ref],
      coverage: { partial: true, filesAttempted: 2,
        members: Array(2).fill(expect.objectContaining({ gaps: ["scan-limit"], truncated: true })) },
    });
    const entries = await runWorkspaceAskTurn({ scope, question: "Checkout", agent, limits: { scanEntries: 4 } });
    expect(entries).toMatchObject({ status: "insufficient-evidence", coverage: { filesAttempted: 0 } });
    const payload = await runWorkspaceAskTurn({ scope, question: "Checkout", agent, limits: { evidenceChars: 40 } });
    expect(payload).toMatchObject({ status: "failed", reason: "budget-exhausted" });
    expect(payload.coverage.evidenceChars).toBeLessThanOrEqual(40);
    expect(agent.calls).toHaveLength(1);
  });

  it("refuses an over-budget tool batch before work and bounds provider requests across retries", async () => {
    const { api, scope } = await fixture();
    const tool = { id: "read", name: "get_page", arguments: JSON.stringify(api.ref) };
    const batch = scripted(callTools(tool, { ...tool, id: "next" }));
    const exhausted = await runWorkspaceAskTurn({
      scope, question: "Checkout", agent: batch.agent, limits: { toolCalls: 1 },
    });
    expect(exhausted).toMatchObject({
      status: "failed", reason: "budget-exhausted", coverage: { toolCalls: 0, requests: 1 },
    });
    const next = scripted(answer("malformed JSON"));
    const limited = await runWorkspaceAskTurn({ scope, question: "Checkout", agent: next.agent, limits: { requests: 1 } });
    expect(limited).toMatchObject({ status: "failed", reason: "budget-exhausted", coverage: { requests: 1 } });
    expect(next.model.requests).toHaveLength(1);
    expect(next.model.requests[0].tools).toBeNull();
  });

  it("reserves bytes before reads and reports an oversized Page beside the other member's evidence", async () => {
    const { api, web, scope } = await fixture();
    await writePage(api.wikiDir, "checkout-flow", API_PROSE + " extra".repeat(4096));
    const agent = createFakeAgent({ respond: reply([web.ref]) });
    const result = await runWorkspaceAskTurn({
      scope, question: "Checkout", agent, limits: { pageBytes: 1024, scanBytes: 1400 },
    });
    expect(result).toMatchObject({
      status: "answered", pages: [web.ref],
      coverage: { filesAttempted: 2, members: expect.arrayContaining([
        expect.objectContaining({ projectId: api.projectId, pagesRead: 0, truncated: true, gaps: ["page-size-limit"] }),
      ]) },
    });
    expect(result.coverage.scanBytesCharged).toBeLessThanOrEqual(1400);
    expect(agent.calls[0].prompt).not.toContain(API_PROSE);
  });

  it("refuses an oversized provider context before sending a request", async () => {
    const { scope } = await fixture();
    const { agent, model } = scripted();
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent, limits: { inputTokens: 10 } });
    expect(result).toMatchObject({ status: "failed", reason: "budget-exhausted", coverage: { requests: 0 } });
    expect(model.requests).toHaveLength(0);
  });

  it.each(["cancelled", "timeout"] as const)("ends a %s turn while the Agent is waiting", async (reason) => {
    const { scope } = await fixture();
    const abort = new AbortController();
    const stalled = scripted((request) => new Promise((resolve) => {
      request.signal?.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
      if (reason === "cancelled") abort.abort();
    }));
    expect(await runWorkspaceAskTurn({
      scope, question: "Checkout", agent: stalled.agent, signal: abort.signal, limits: { timeoutMs: 1000 },
    })).toMatchObject({ status: "failed", reason });
    expect(stalled.model.requests).toHaveLength(1);
    expect(stalled.model.requests[0].signal?.aborted).toBe(true);
  });

  it("redacts path-shaped free text in the model context and returned answers and quotes", async () => {
    const { api, scope } = await fixture();
    const path = "C:\\Users\\Private Name\\repo";
    const prose = `Checkout documents the file \`${path}\` and its purpose.`;
    await writePage(api.wikiDir, "checkout-flow", prose);
    const agent = createFakeAgent({ respond: reply([api.ref], [{ ...api.ref, quote: path }], `Path was (${path}).`) });
    const result = await runWorkspaceAskTurn({ scope, question: `Checkout "${path}"`, agent });
    expect(result).toMatchObject({ status: "answered", quotes: [{ verified: false }] });
    expect(agent.calls[0].prompt).not.toContain("Private Name");
    expect(JSON.stringify(result)).not.toContain("Private Name");
  });

  it("redacts Windows rooted paths before search excerpting and in the answer", async () => {
    const { api, scope } = await fixture();
    const rooted = "\\Users\\SamplePerson\\InternalRepo";
    expect(win32.isAbsolute(rooted)).toBe(true);
    await writePage(api.wikiDir, "checkout-flow", `Checkout uses ${rooted} for its records.`);
    const agent = createFakeAgent({ respond: reply([api.ref], [], `Checkout path was ${rooted}.`) });
    const result = await runWorkspaceAskTurn({ scope, question: "Checkout", agent });
    expect(result).toMatchObject({ status: "answered" });
    expect(agent.calls[0].prompt).not.toContain("SamplePerson");
    expect(JSON.stringify(result)).not.toContain("SamplePerson");
  });
});
