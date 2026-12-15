import { execFile } from "node:child_process";
import { appendFile, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addProject } from "@/lib/projects/registry";
import { updateWorkspace } from "@/lib/projects/workspaces";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import { cacheDir, featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { createImpactTransportFixture, transportRoute, transportSecret } from "@/test/workspace-impact-transport";
import { hintAlias, wireBytes } from "./hint";
import {
  expandWorkspaceImpact, explainWorkspaceImpact, hintWorkspaceImpact, ImpactExpansionSchema, ImpactHintSchema,
  summarizeWorkspaceImpact, type ImpactHint,
} from "./index";
import { digest } from "./snapshot";
import * as analysis from "./analysis";
import * as snapshots from "./snapshot";

const execute = promisify(execFile);
const id = (n: number) => String(n).padStart(26, "0");

describe("progressive Workspace impact", { timeout: 40_000 }, () => {
  let root: string;
  let state: string;
  let fixture: Awaited<ReturnType<typeof createImpactTransportFixture>>;
  beforeAll(async () => {
    root = await scratchDir("impact-progressive-");
    state = join(root, "state");
    vi.stubEnv(TEST_STATE_DIR_ENV, state);
    vi.stubEnv("CODEWIKI_TARGET", join(root, "unused"));
    fixture = await createImpactTransportFixture(root);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (root) await rm(root, { force: true, recursive: true, maxRetries: 3 });
  });
  const request = () => ({
    version: 1, workspaceId: fixture.workspace.id, member: fixture.member,
    input: { kind: "seeds", seeds: [{ kind: "file", path: transportRoute }] },
  });
  const query = (extra: object = {}) => hintWorkspaceImpact({ ...request(), mode: "hint", ...extra });
  const expand = (hint: ImpactHint, extra: object = {}) => expandWorkspaceImpact({
    version: 1, mode: "expand", workspaceId: fixture.workspace.id, context: hint.context,
    ids: [hint.candidates[0].id], ...extra,
  });
  const folder = () => join(cacheDir(state), "workspace-impact-hint-v1");
  const slot = (hint: ImpactHint) => join(folder(), digest(fixture.workspace.id) + "-" +
    Number.parseInt(hint.context!.id.slice(3, 5), 16) % 64 + ".json");

  it("uses a single traversal and issues compact aliases independently of summary truncation", async () => {
    const analyze = vi.spyOn(analysis, "analyze");
    try {
      const hint = ImpactHintSchema.parse(await query());
      expect(analyze).toHaveBeenCalledTimes(1);
      expect(wireBytes(hint)).toBeLessThanOrEqual(3072);
      expect(hint.candidates[0].reach).toBe("expanded");
      expect(hint.members[hint.candidates[0].member].name).toBe("consumer");
      const http = hint.candidates.find(c => c.via.some(i => hint.reasons[i].strength === "route-only"))!;
      expect(http.anchor).toMatchObject({ path: "client.ts", basis: "current" });
      expect(hint.reasons[http.via[0]].http?.method).toBe("GET");
      const pkg = hint.candidates.find(c => c.via.some(i => hint.reasons[i].strength === "manifest-only"))!;
      expect(pkg).toMatchObject({ kind: "member", anchor: { path: "package.json" } });
      expect(hint.next.verify).toContain("imports-symbols-and-reexports");
      expect(hint.next.verify).toContain("method-service-and-fields");
      const narrow = await summarizeWorkspaceImpact({ ...request(), limits: { items: 0 } });
      expect(narrow.items).toHaveLength(0);
      const detail = ImpactExpansionSchema.parse(await expand(hint, { ids: [pkg.id, http.id, http.id] }));
      expect(detail.items).toHaveLength(2);
      expect(detail.items.flatMap(i => i.paths!.flat()).every(i => detail.evidence[i])).toBe(true);
      expect(detail.evidence.some(e => e.package?.name === "@demo/orders")).toBe(true);
      expect(detail.evidence.some(e => e.locations?.some(l => l.path === "client.ts"))).toBe(true);
      expect(detail.omitted.paths).toBe(0);
      expect(detail.gaps).toEqual(hint.gaps);
      expect(detail.hintOmitted).toEqual(hint.omitted);
      expect(wireBytes(detail)).toBeLessThanOrEqual(6144);
      const filtered = await expand(hint, { ids: [pkg.id], include: ["freshness"] });
      expect(filtered.items[0].paths).toBeUndefined();
      expect(filtered.evidence.every(e => !e.locations && !!e.freshness && !!e.review)).toBe(true);
      expect(filtered.gaps).toEqual(hint.gaps);
      expect(JSON.stringify([hint, detail, filtered])).not.toContain(transportSecret);
      expect(JSON.stringify([hint, detail])).not.toContain(root);
      const v1 = await summarizeWorkspaceImpact(request());
      await expect(explainWorkspaceImpact({
        version: 1, workspaceId: fixture.workspace.id, context: v1.context, ids: [http.id],
      })).rejects.toThrow();
      await expect(expand(hint, { ids: [v1.items[0].id] })).rejects.toThrow();
      expect(await query()).toEqual(hint);
    } finally {
      analyze.mockRestore();
    }
  });

  it("refuses unissued, cross-context and forged aliases, wrong scope, invalid sections, versions and bounds", async () => {
    const a = await query();
    const b = await query({ budget: { maxCandidates: 1 } });
    expect(b.context!.id).not.toBe(a.context!.id);
    expect(b.candidates).toHaveLength(1);
    expect(b.omitted.candidates).toBeGreaterThan(0);
    expect(b.omitted.paths).toBeGreaterThan(0);
    const stored = JSON.parse(await readFile(slot(b), "utf8"));
    const canonical = (await summarizeWorkspaceImpact(request())).items.find(i => !stored.issuedIds.includes(i.id))!;
    await expect(expand(b, { ids: [hintAlias(b.context!, canonical.id)] })).rejects.toThrow("not issued");
    await expect(expand(b, { ids: [a.candidates[0].id] })).rejects.toThrow("not issued");
    await expect(expand(b, { workspaceId: "other" })).rejects.toThrow("different Workspace");
    await expect(expand(b, { context: { ...b.context, workspaceId: "other" }, workspaceId: "other" })).rejects.toThrow("evicted");
    for (const extra of [{ version: 2 }, { mode: "auto" }, { include: [] }, { include: ["source"] },
      { member: id(3) }, { maxResponseBytes: 8193 }, { input: request().input }, { ids: Array.from({ length: 6 }, (_, i) => "c_" + String(i).repeat(24)) }]) {
      await expect(expand(b, extra)).rejects.toThrow();
    }
    for (const extra of [{ version: 2 }, { limits: { items: 1 } }, { signals: { risk: "guess" } },
      { budget: { maxCandidates: 17 } }, { budget: { maxResponseBytes: 1023 } },
      { budget: { maxResponseBytes: 8193 } }, { input: { kind: "commits", base: "--help", head: "HEAD" } },
      { input: { kind: "seeds", seeds: [{ kind: "file", path: "../outside" }] } }]) {
      await expect(query(extra)).rejects.toThrow();
    }
    await expect(query({ member: fixture.outsideId })).rejects.toThrow("does not belong");
    await expect(expandWorkspaceImpact({
      version: 1, mode: "expand", context: b.context, ids: [b.candidates[0].id],
    }, { workspaceLocation: fixture.outside })).rejects.toThrow("evidence changed");
  });

  it("does not analyze or claim coverage on advisory paths and still checks the caller's scope", async () => {
    const analyze = vi.spyOn(analysis, "analyze");
    try {
      const local = { mode: "auto", signals: { scope: "local", risk: "low", consumers: "known" } };
      expect(await query(local)).toMatchObject({
        requested: "auto", selected: "independent", context: null, status: "partial", omitted: { unknown: true },
      });
      await expect(query({ ...local, member: fixture.outsideId })).rejects.toThrow("does not belong");
      expect(await query({ mode: "auto", signals: { intent: "architecture-review" } })).toMatchObject({
        selected: "full", next: { verify: expect.arrayContaining(["request-v1-summary"]) },
      });
      expect(await query({ mode: "auto", signals: { evidence: "stale" } })).toMatchObject({
        selected: "source-fallback", reason: "stale", context: null,
      });
      expect(analyze).not.toHaveBeenCalled();
      expect(await query({ mode: "auto" })).toMatchObject({ requested: "auto", selected: "hint", reason: "unknown-risk" });
      expect(analyze).toHaveBeenCalledOnce();
    } finally {
      analyze.mockRestore();
    }
  });

  it("keeps byte limits exact under Unicode labels, partial analysis, missing input and coverage overflow", async () => {
    await addProject({ path: fixture.consumer, name: "商品📦".repeat(24) });
    try {
      for (const maxResponseBytes of [1024, 1241, 1999, 2400, 3072, 8192]) {
        const hint = ImpactHintSchema.parse(await query({ budget: { maxResponseBytes } }));
        expect(wireBytes(hint)).toBeLessThanOrEqual(maxResponseBytes);
        if (hint.context) {
          const result = ImpactExpansionSchema.parse(await expand(hint, { maxResponseBytes }));
          expect(wireBytes(result)).toBeLessThanOrEqual(maxResponseBytes);
          if (result.overflow) expect(result.gaps[0].code).toBe("safety-metadata-overflow");
          else expect(result.gaps).toEqual(hint.gaps);
        }
      }
      const long = "界".repeat(145);
      const input = { kind: "seeds", seeds: Array.from({ length: 12 }, (_, i) => ({ kind: "file", path: long + i })) };
      const over = await query({ budget: { maxResponseBytes: 1024 }, input });
      expect(over).toMatchObject({ overflow: true, context: null, omitted: { unknown: true }, gaps: [{ code: "safety-metadata-overflow" }] });
      expect(wireBytes(over)).toBeLessThanOrEqual(1024);
      const empty = await query({ limits: { nodes: 0, scanFiles: 0, scanEntries: 0 } });
      expect(empty).toMatchObject({ candidates: [], context: null, status: "partial", omitted: { unknown: true } });
      expect(empty.gaps.some(g => g.status === "truncated")).toBe(true);
      const noNodes = await query({ limits: { nodes: 0 } });
      expect(noNodes.omitted.candidates).toBeGreaterThan(0);
      expect(noNodes.omitted.evidence).toBeGreaterThan(0);
      expect(noNodes.omitted.paths).toBeGreaterThan(0);
      const hidden = await query({ budget: { maxCandidates: 0 } });
      expect(hidden).toMatchObject({ candidates: [], reasons: [], context: null, status: "partial" });
      expect(hidden.omitted.candidates).toBeGreaterThan(0);
      const unexamined = await query({ limits: { edges: 0 } });
      expect(unexamined.gaps.some(g => g.code === "edge-limit")).toBe(true);
      expect(unexamined.omitted.unknown).toBe(true);
      const noEdges = await query({ limits: { depth: 0 } });
      expect(noEdges.omitted.candidates).toBeGreaterThan(0);
      expect(noEdges.omitted.paths).toBeGreaterThan(0);
      const pathLimit = await query({ limits: { paths: 1 } });
      expect(pathLimit.omitted.paths).toBeGreaterThan(0);
      expect(pathLimit.omitted.unknown).toBe(true);
    } finally {
      await addProject({ path: fixture.consumer, name: "consumer" });
    }
  });

  it("keeps old paths, copied files and deletion basis distinct on a declared external diff", async () => {
    const diff = [
      "diff --git a/old.ts b/renamed.ts", "similarity index 100%", "rename from old.ts", "rename to renamed.ts",
      "diff --git a/other.ts b/copy.ts", "similarity index 100%", "copy from other.ts", "copy to copy.ts",
      "diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "",
    ].join("\n");
    const hint = await query({ budget: { maxResponseBytes: 8192 },
      input: { kind: "diff", base: fixture.base, source: "external", diff } });
    const changes = hint.reasons.map(v => v.change);
    expect(changes).toContainEqual({ status: "renamed", path: "renamed.ts", oldPath: "old.ts" });
    expect(changes).toContainEqual({ status: "copied", path: "copy.ts", oldPath: "other.ts" });
    expect(changes).toContainEqual({ status: "deleted", path: "gone.ts" });
    expect(hint.candidates.filter(c => c.path === "old.ts")).toHaveLength(1);
    expect(hint.candidates.some(c => c.anchor?.basis === "head")).toBe(false);
    expect(hint.next.verify).toContain("compare-supplied-diff-to-base");
  });

  it("validates cache content and does not trust cache retention or a changed input", async () => {
    const hint = await query({ input: { kind: "diff", base: fixture.base, source: "external", diff: fixture.diff } });
    expect(hint.basis).toMatchObject({ kind: "diff", source: "external", base: fixture.base });
    expect(hint.gaps.some(g => g.code === "requested-source-differs-from-current-checkout")).toBe(true);
    const file = slot(hint);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(transportSecret);
    expect(raw).not.toContain(root);
    const record = JSON.parse(raw);
    for (const change of [
      { version: 2 }, { snapshot: "0".repeat(64) }, { input: { ...record.input, diffHash: "0".repeat(64) } },
      { issuedIds: [...record.issuedIds, "ii_" + "f".repeat(64)] },
      { issuedIds: [...record.issuedIds, record.issuedIds[0]] },
      { projection: { ...record.projection, budget: { maxCandidates: 1, maxResponseBytes: 8192 } } },
    ]) {
      await writeFile(file, JSON.stringify({ ...record, ...change }));
      await expect(expand(hint)).rejects.toMatchObject({ outcome: "conflict" });
    }
    await writeFile(file, "{");
    await expect(expand(hint)).rejects.toThrow("evicted");
    await unlink(file);
    await expect(expand(hint)).rejects.toThrow("evicted");
    const held = folder() + "-held";
    await rename(folder(), held);
    try {
      await writeFile(folder(), "blocked");
      const partial = await query();
      expect(partial.context).toBeNull();
      expect(partial.candidates.length).toBeGreaterThan(0);
      expect(partial.candidates.every(c => !c.id)).toBe(true);
      expect(partial.gaps.map(g => g.code)).toContain("analysis-context-cache-unavailable");
    } finally {
      await unlink(folder());
      await rename(held, folder());
    }
  });

  it("rejects creations, deletions, dirty or staged edits, HEAD, map, membership and policy changes", async () => {
    const hint = await query();
    const stale = () => expect(expand(hint)).rejects.toMatchObject({ outcome: "conflict" });
    const file = join(fixture.consumer, "client.ts");
    const source = await readFile(file);
    const added = join(fixture.consumer, "new-caller.ts");
    const map = featureMapPath(join(fixture.consumer, WIKI_DIR));
    const policy = wikiPolicyPath(join(fixture.consumer, WIKI_DIR));
    const git = (...args: string[]) => execute("git", args, { cwd: fixture.consumer });
    try {
      await writeFile(added, 'const load = fetch("/api/orders");');
      await stale();
      await unlink(added);
      await unlink(file);
      await stale();
      await writeFile(file, source);
      await appendFile(file, "\n// dirty");
      await stale();
      await git("add", "--", "client.ts");
      await writeFile(file, source);
      await stale();
      await git("restore", "--staged", "--", "client.ts");
      for (const path of [map, policy]) {
        const original = await readFile(path);
        try {
          await appendFile(path, "\n");
          await stale();
        } finally {
          await writeFile(path, original);
        }
      }
      await updateWorkspace(fixture.workspace.id, { members: [fixture.provider, fixture.consumer, fixture.outside] });
      await stale();
      await updateWorkspace(fixture.workspace.id, { members: [fixture.provider, fixture.consumer] });
      expect((await expand(hint)).items.length).toBeGreaterThan(0);
      await git("-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
        "commit", "--no-verify", "--allow-empty", "-qm", "Move HEAD without changing files");
      await stale();
    } finally {
      await rm(added, { force: true });
      await writeFile(file, source);
      await git("restore", "--staged", "--", "client.ts");
      await updateWorkspace(fixture.workspace.id, { members: [fixture.provider, fixture.consumer] });
    }
  });

  it("refuses a checkout switch during replay, propagates cancellation and never returns a stale success", async () => {
    const hint = await query();
    const read = snapshots.ImpactSnapshot.prototype.read;
    const controller = new AbortController();
    const probe = vi.spyOn(snapshots.ImpactSnapshot.prototype, "read").mockImplementation(async function (this: snapshots.ImpactSnapshot, ...args) {
      if (args[0] === "client.ts") controller.abort();
      return read.apply(this, args);
    });
    try {
      const cancelled = await hintWorkspaceImpact({ ...request(), mode: "hint" }, { signal: controller.signal });
      expect(controller.signal.aborted).toBe(true);
      expect(cancelled).toMatchObject({ context: null, status: "unavailable", gaps: [{ code: "analysis-cancelled" }] });
      await expect(expandWorkspaceImpact({
        version: 1, mode: "expand", workspaceId: fixture.workspace.id, context: hint.context, ids: [hint.candidates[0].id],
      }, { signal: controller.signal })).rejects.toThrow("cancellation");
    } finally {
      probe.mockRestore();
    }
    expect((await query({ limits: { timeMs: 1 } })).gaps[0].code).toBe("analysis-deadline");
    await expect(expand(hint, { timeMs: 1 })).rejects.toThrow("deadline");
    let moved = false;
    const probeHead = vi.spyOn(snapshots.ImpactSnapshot.prototype, "read").mockImplementation(async function (this: snapshots.ImpactSnapshot, ...args) {
      if (!moved && args[0] === "client.ts") {
        moved = true;
        await execute("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
          "commit", "--no-verify", "--allow-empty", "-qm", "Switch during read"], { cwd: fixture.consumer });
      }
      return read.apply(this, args);
    });
    try {
      await expect(expand(hint)).rejects.toThrow("evidence changed");
      expect(moved).toBe(true);
    } finally {
      probeHead.mockRestore();
    }
  });

  it("keeps duplicate labels and checkout identities separate and refuses linked paths and an ambiguous Project id", async () => {
    const link = join(fixture.provider, "borrowed");
    await symlink(fixture.outside, link, "junction");
    try {
      for (const mode of ["auto", "hint"]) {
        await expect(query({ mode, signals: { risk: "low", consumers: "known", scope: "local" },
          input: { kind: "seeds", seeds: [{ kind: "file", path: "borrowed/outside.ts" }] } })).rejects.toThrow();
      }
    } finally {
      await unlink(link);
    }
    const file = wikiPolicyPath(join(fixture.consumer, WIKI_DIR));
    const original = await readFile(file);
    const first = await query();
    try {
      await addProject({ path: fixture.consumer, name: "provider" });
      await writeFile(file, JSON.stringify({ project: { id: fixture.member } }));
      await expect(query()).rejects.toThrow("several Workspace checkouts");
      await expect(expand(first)).rejects.toThrow("evidence changed");
      const explicit = await query({ member: first.members[first.origin!].id });
      expect(new Set(explicit.members.map(m => m.id)).size).toBe(2);
      expect(new Set(explicit.members.map(m => m.name)).size).toBe(1);
      expect(explicit.members.every(m => m.checkout === "ambiguous")).toBe(true);
      expect(explicit.gaps.filter(g => g.code === "ambiguous-project-checkout")).toHaveLength(2);
      expect(explicit.reasons.find(v => v.http)?.effect).toBe("review-only");
    } finally {
      await writeFile(file, original);
      await addProject({ path: fixture.consumer, name: "consumer" });
    }
  });

  it("distinguishes unavailable members, broken References and an unresolved seed from empty safe output", async () => {
    const held = fixture.consumer + "-absent";
    const missing = join(fixture.provider, transportRoute);
    const source = await readFile(missing);
    await rename(fixture.consumer, held);
    try {
      await unlink(missing);
      const result = await query();
      const member = result.members.findIndex(m => m.checkout === "unavailable");
      expect(member).toBeGreaterThanOrEqual(0);
      expect(result.gaps.some(g => g.member === member && g.code === "member-source-missing-or-moved")).toBe(true);
      expect(result.gaps.some(g => g.code === "broken-feature-reference")).toBe(true);
      expect(result.omitted.unknown).toBe(true);
      const file = result.candidates.find(c => c.path === transportRoute);
      expect(file).toMatchObject({ kind: "file", searchWithin: "member" });
      expect(file?.anchor).toBeUndefined();
      const unavailable = await query({ member: result.members[member].id });
      expect(unavailable).toMatchObject({ status: "unavailable", candidates: [], context: null, omitted: { unknown: true } });
      expect(unavailable.gaps.some(g => g.member === unavailable.origin && g.code === "member-source-missing-or-moved")).toBe(true);
      const empty = await query({ input: { kind: "seeds", seeds: [{ kind: "feature", featureId: id(404) }] } });
      expect(empty).toMatchObject({ status: "partial", context: null, candidates: [] });
      expect(empty.next.verify).toContain("report-unresolved-scope");
      expect(empty.gaps.some(g => g.code === "feature-seed-unresolved")).toBe(true);
    } finally {
      await rename(held, fixture.consumer);
      await writeFile(missing, source);
    }
  });
});
