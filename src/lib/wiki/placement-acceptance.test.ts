/**
 * Evidence placement's read-side acceptance rows (ADR-0059), end to end on real
 * git: a scratch code repository C, cloned over file:// from a server that
 * hands out any object it is asked for, read through a wiki repository W that
 * sits beside it. Each row is read through every Drift surface that places
 * evidence (the sweep, cached and not; `checkDriftForPaths`, which backs
 * check_drift; `capabilitySearchHits`; repair proposals), because the
 * contract is that they agree, and that none reports the checkout's age as
 * drift.
 *
 *   server main:  c1 ─ c2 ─ c3        c1: src/auth.ts (login), src/session.ts (refresh)
 *                                     c2: src/audit.ts (audit)
 *                                     c3: src/session.ts renamed to src/tokens.ts
 *   server only:  c3 ─ pr             (refs/pull/1/head: no clone fetches it)
 *
 * C is a full clone whose main was reset to c2 after the clone, so origin/main
 * (c3) is ahead of HEAD: c3 is on the Trunk basis and not contained in HEAD,
 * which is what **Checkout behind** means. src/tokens.ts does not exist at c2,
 * so every Reference into it would read Broken if it were compared.
 *
 * Lag is read the way the drift dashboard and get_page read it: on the Trunk
 * basis of the one placement the sweep (or the Page read) opened.
 */

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDriftForPaths } from "@/lib/drift/affected";
import { splitPage } from "@/lib/drift/frontmatter";
import { contentHash } from "@/lib/drift/hash";
import { proposeRepairsForPage } from "@/lib/drift/repair";
import { sweepDrift } from "@/lib/drift/sweep";
import { _clearSweepCache } from "@/lib/drift/sweep-cache";
import { resolveSymbol } from "@/lib/drift/symbol-index";
import { systemGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import {
  bareServer,
  cloneVia,
  commit,
  hermeticScratch,
  packCount,
  scratchGit,
  type CloneOptions,
  type HermeticScratch,
} from "@/test/scratch-clones";
import { capabilitySearchHits } from "./capability-search";
import { _resetPlacementMemoForTests } from "./evidence-placement";
import { freshnessAnchor, lagUnknown } from "./lag";
import { _resetTrunkOrderCacheForTests, measureWikiLag, readTrunkBasis } from "./lag-trunk";
import { pageFreshness } from "./page-freshness";
import type { WikiTarget } from "./target";

const T = 1_700_000_000;

const AUTH = `export function login(user: string): boolean {
  return user.length > 0;
}
`;
const SESSION = `export function refresh(token: string): string {
  return token.trim();
}
`;
const AUDIT = `export function audit(event: string): void {
  console.log(event);
}
`;

let scratch: HermeticScratch;
let server: { path: string; url: string };
let c1: string;
let c2: string;
let c3: string;
let pr: string;
/** C: main and HEAD at c2, origin/main at c3. */
let behind: string;
let dirs = 0;

/** A stamp as Pages store one today: the 7-character abbreviation. */
const stamp = (sha: string) => sha.slice(0, 7);

type SymbolRef = { kind: "symbol"; path: string; symbol: string; located_at?: string; hashed?: string };
type FileRef = { kind: "file"; path: string };
type Cap = { path: string; symbol: string; purpose: string; hashed: string };

/** The body and signature hashes of `symbol` in `source`, as capture takes them. */
async function hashes(source: string, symbol: string): Promise<{ body_hash: string; signature_hash: string }> {
  const resolved = await resolveSymbol(source, "typescript", symbol);
  if (!resolved) throw new Error(`fixture: ${symbol} does not resolve`);
  return { body_hash: contentHash(resolved.text), signature_hash: contentHash(resolved.signature) };
}

/** The YAML lines of one Reference or Capability's hashes, taken from `source`. */
async function hashLines(source: string | undefined, symbol: string, indent: string): Promise<string[]> {
  if (source === undefined) return [];
  const { body_hash, signature_hash } = await hashes(source, symbol);
  return [`${indent}body_hash: "${body_hash}"`, `${indent}signature_hash: "${signature_hash}"`];
}

async function pageSource(
  slug: string,
  anchor: string,
  refs: ReadonlyArray<SymbolRef | FileRef>,
  caps: readonly Cap[] = [],
): Promise<string> {
  const lines = [
    "---",
    `id: ${slug.toUpperCase().replace(/-/g, "")}`,
    `title: ${slug}`,
    "type: module",
    `generated_at_sha: "${anchor}"`,
    "references:",
  ];
  for (const ref of refs) {
    lines.push(`  - kind: ${ref.kind}`, `    path: ${ref.path}`);
    if (ref.kind === "symbol") {
      lines.push(`    symbol: ${ref.symbol}`);
      if (ref.located_at) lines.push(`    located_at: "${ref.located_at}"`);
      lines.push(...(await hashLines(ref.hashed, ref.symbol, "    ")));
    }
  }
  if (caps.length > 0) lines.push("capabilities:");
  for (const cap of caps) {
    lines.push(
      `  - path: ${cap.path}`,
      `    symbol: ${cap.symbol}`,
      `    purpose: ${cap.purpose}`,
      "    status: exported",
      ...(await hashLines(cap.hashed, cap.symbol, "    ")),
    );
  }
  lines.push("---", "", `# ${slug}`, "");
  return lines.join("\n");
}

/** A wiki repository W beside the scratch clones, holding the given Pages. */
async function wikiRepository(pages: Record<string, string>): Promise<string> {
  dirs += 1;
  const wikiDir = join(scratch.dir, `w${dirs}`);
  await mkdir(wikiDir, { recursive: true });
  for (const [slug, source] of Object.entries(pages)) {
    await writeFile(join(wikiDir, `${slug}.mdx`), source, "utf8");
  }
  return wikiDir;
}

async function freshClone(opts: CloneOptions = {}): Promise<string> {
  dirs += 1;
  const dest = join(scratch.dir, `c${dirs}`);
  await cloneVia(server.url, dest, opts);
  return dest;
}

/**
 * systemGit, recording every string argument any method is handed, and each
 * history read by method name, so a test can prove what never reached git.
 */
function spyingGit(): { git: GitPort; argv: string[]; history: Record<string, string[]> } {
  const argv: string[] = [];
  const history: Record<string, string[]> = {
    changedFilesSince: [],
    showFileAtSha: [],
    renamedFilesSince: [],
  };
  const git: GitPort = new Proxy(systemGit, {
    get(target, name) {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const strings = args.flat().filter((arg): arg is string => typeof arg === "string");
        argv.push(...strings);
        if (typeof name === "string" && name in history) history[name].push(strings[1] ?? "");
        return (member as (...a: unknown[]) => unknown).apply(git, args);
      };
    },
  });
  return { git, argv, history };
}

/** Lag for every swept Page, measured as the drift dashboard does: on the sweep's own placement. */
async function sweptLag(
  swept: Extract<Awaited<ReturnType<typeof sweepDrift>>, { ok: true }>,
  git?: GitPort,
) {
  const measured = await measureWikiLag({
    placement: swept.placement,
    pages: swept.pages.map((page) => ({
      key: page.slug,
      anchor: freshnessAnchor(page),
      files: page.refs.map((ref) => ref.ref.path),
    })),
    ...(git ? { git } : {}),
  });
  const reading = await readTrunkBasis(swept.placement, measured.order, {
    ...(git ? { git } : {}),
    now: () => 0,
  });
  return { ...measured, reading };
}

/** A Page's freshness as get_page reads it, from the source a wiki holds. */
async function readFreshness(target: WikiTarget, slug: string, source: string, git?: GitPort) {
  const split = splitPage(source);
  if (!split) throw new Error(`fixture page ${slug} does not parse`);
  return pageFreshness(target, { key: slug, frontmatter: split.frontmatter }, git ? { git } : {});
}

beforeAll(async () => {
  scratch = await hermeticScratch();
  const seed = join(scratch.dir, "seed");
  await scratchGit(scratch.dir, "init", "--quiet", seed);
  c1 = await commit(seed, { "src/auth.ts": AUTH, "src/session.ts": SESSION }, "c1", T + 1);
  c2 = await commit(seed, { "src/audit.ts": AUDIT }, "c2", T + 2);
  c3 = await commit(seed, { "src/session.ts": null, "src/tokens.ts": SESSION }, "c3: rename", T + 3);

  server = await bareServer(join(scratch.dir, "server.git"));
  await scratchGit(seed, "push", "--quiet", server.url, "main");
  await scratchGit(seed, "checkout", "--quiet", "--detach", c3);
  pr = await commit(seed, { "src/pr.ts": "export const pr = 1;\n" }, "pr", T + 4);
  await scratchGit(seed, "push", "--quiet", server.url, "HEAD:refs/pull/1/head");

  behind = await freshClone();
  await scratchGit(behind, "reset", "--quiet", "--hard", c2);
  expect((await scratchGit(behind, "rev-parse", "HEAD", "origin/main")).split(/\r?\n/).filter(Boolean)).toEqual([
    c2,
    c3,
  ]);
}, 120_000);

afterAll(async () => {
  await scratch?.cleanup();
});

beforeEach(() => {
  scratch.stubForCodeUnderTest();
  vi.stubEnv(TRUNK_REMOTE_ENV, undefined);
  _resetPlacementMemoForTests();
  _resetTrunkOrderCacheForTests();
  _clearSweepCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _clearSweepCache();
});

// Every case opens several placements, each a dozen git spawns, and some
// clone over file:// first, which a loaded Windows runner can take seconds over.
describe("Evidence placement read side, on real clones (ADR-0059)", { timeout: 60_000 }, () => {
  it("W newer than C: every Drift surface holds the Page out of comparison, and none reads it Broken", async () => {
    const wikiDir = await wikiRepository({
      ahead: await pageSource(
        "ahead",
        stamp(c3),
        [
          { kind: "symbol", path: "src/tokens.ts", symbol: "refresh", hashed: SESSION },
          { kind: "symbol", path: "src/auth.ts", symbol: "login", hashed: AUTH },
        ],
        [{ path: "src/tokens.ts", symbol: "refresh", purpose: "refresh an expired session token", hashed: SESSION }],
      ),
    });
    const target: WikiTarget = { cwd: behind, wikiDir };
    const notCompared = { cause: "checkout-behind", value: "evidence", commit: stamp(c3) };

    const swept = await sweepDrift({ target, selection: { kind: "all" } });
    if (!swept.ok) throw new Error(swept.message);
    expect(swept.placement.facts).toMatchObject({
      head: c2,
      shape: { kind: "wiki-repository", why: "outside-work-tree" },
      basis: { kind: "tracking", ref: "origin/main", tip: c3 },
    });
    expect(swept.pages).toHaveLength(1);
    const [row] = swept.pages;
    expect(row.state).toBe("unknown");
    expect(row.refs.map((ref) => ref.status)).toEqual(["unknown", "unknown"]);
    for (const ref of row.refs) expect(ref.notCompared).toEqual(notCompared);
    expect(row.placement).toEqual({ trunk: "main", newer: [stamp(c3)], shallow: [], incomplete: false });

    // The cached sweep, which the dashboard and the sidebar serve, reads alike.
    const cached = await sweepDrift({ target, selection: { kind: "all" }, cached: true });
    if (!cached.ok) throw new Error(cached.message);
    expect(cached.pages.map((page) => [page.slug, page.state, page.placement])).toEqual([
      ["ahead", "unknown", row.placement],
    ]);

    const live = await checkDriftForPaths(target, ["src/tokens.ts", "src/auth.ts"]);
    expect(live).toMatchObject({ ok: true, pages: [], checkoutBehind: 1 });

    const hits = await capabilitySearchHits(behind, wikiDir, "refresh an expired session token");
    expect(hits).toEqual([
      expect.objectContaining({
        symbol: "refresh",
        page: { slug: "ahead", title: "ahead" },
        checkoutBehind: true,
        driftState: "unknown",
        verifiable: false,
        stale: false,
      }),
    ]);

    // No proposal for a Reference nobody compared: nothing reads it Broken.
    expect(await proposeRepairsForPage("ahead", target)).toEqual({ slug: "ahead", repairs: [] });

    // Lag counts trunk commits, which do not depend on HEAD: the newer anchor
    // is the basis tip, so nothing has landed since, on a basis that names it.
    const lag = await sweptLag(swept);
    expect(lag.lag.get("ahead")).toMatchObject({ kind: "known", commits: 0 });
    expect(lag.reading).toMatchObject({
      ref: "origin/main",
      label: `origin/main@${c3.slice(0, 12)}`,
      local: { tip: c2 },
    });
  });

  it("location newer: only the Reference located at a commit newer than HEAD goes uncompared", async () => {
    // Written at c1 against src/session.ts, repaired at c3 after the rename;
    // this C sits between the two.
    const wikiDir = await wikiRepository({
      moved: await pageSource(
        "moved",
        stamp(c1),
        [
          { kind: "symbol", path: "src/tokens.ts", symbol: "refresh", located_at: stamp(c3), hashed: SESSION },
          { kind: "symbol", path: "src/auth.ts", symbol: "login", hashed: AUTH },
        ],
        [{ path: "src/tokens.ts", symbol: "refresh", purpose: "refresh an expired session token", hashed: SESSION }],
      ),
    });
    const target: WikiTarget = { cwd: behind, wikiDir };
    const located = { cause: "checkout-behind", value: "location", commit: stamp(c3) };

    const swept = await sweepDrift({ target, selection: { kind: "all" } });
    if (!swept.ok) throw new Error(swept.message);
    const [row] = swept.pages;
    expect(row.refs.map((ref) => ref.status)).toEqual(["unknown", "fresh"]);
    expect(row.refs[0].notCompared).toEqual(located);
    expect(row.refs[1].notCompared).toBeUndefined();
    expect(row.state).toBe("unknown");
    expect(row.placement).toEqual({ trunk: "main", newer: [stamp(c3)], shallow: [], incomplete: false });

    // Listed while any selected Reference was compared; counted once none was.
    const both = await checkDriftForPaths(target, ["src/tokens.ts", "src/auth.ts"]);
    if (!both.ok) throw new Error(both.message);
    expect(both.checkoutBehind).toBe(0);
    expect(both.pages.map((page) => page.slug)).toEqual(["moved"]);
    expect(both.pages[0].state).toBe("unknown");
    expect(both.pages[0].refs.map((ref) => [ref.status, ref.notCompared])).toEqual([
      ["unknown", located],
      ["fresh", undefined],
    ]);
    expect(await checkDriftForPaths(target, ["src/tokens.ts"])).toMatchObject({
      ok: true,
      pages: [],
      checkoutBehind: 1,
    });

    const hits = await capabilitySearchHits(behind, wikiDir, "refresh an expired session token");
    expect(hits).toEqual([
      expect.objectContaining({ symbol: "refresh", checkoutBehind: true, driftState: "unknown" }),
    ]);

    expect(await proposeRepairsForPage("moved", target)).toEqual({ slug: "moved", repairs: [] });
  });

  it.each([
    ["a full clone", {}],
    ["a blobless clone", { filter: "blob:none" }],
  ] as const)(
    "absent in W: a value %s lacks never reaches git, and nothing is fetched",
    async (_name, opts: CloneOptions) => {
      const cwd = await freshClone(opts);
      const packs = await packCount(cwd);
      const absent = stamp(pr);
      const wikiDir = await wikiRepository({
        unfetched: await pageSource(
          "unfetched",
          absent,
          [
            { kind: "symbol", path: "src/auth.ts", symbol: "login", hashed: AUTH },
            // Hashless: only a git baseline could compare it.
            { kind: "file", path: "src/auth.ts" },
            // Broken on its hashes, so repair proposals run and read history.
            { kind: "symbol", path: "src/auth.ts", symbol: "logout", hashed: AUTH.replace(/login/g, "logout") },
          ],
          [{ path: "src/auth.ts", symbol: "login", purpose: "check that a user can sign in", hashed: AUTH }],
        ),
        // The control: a placed anchor, whose baseline git is handed in full.
        placed: await pageSource("placed", stamp(c3), [{ kind: "file", path: "src/audit.ts" }]),
      });
      // Every citation still matches: only the absent anchor has anything to say.
      const intactSource = await pageSource("intact", absent, [
        { kind: "symbol", path: "src/audit.ts", symbol: "audit", hashed: AUDIT },
      ]);
      await writeFile(join(wikiDir, "intact.mdx"), intactSource, "utf8");
      const target: WikiTarget = { cwd, wikiDir };
      const spy = spyingGit();

      const swept = await sweepDrift({ target, selection: { kind: "all" }, git: spy.git });
      if (!swept.ok) throw new Error(swept.message);
      expect((await swept.placement.place([absent])).get(absent)).toEqual({
        class: "absent",
        proof: "wiki-repository",
      });
      const bySlug = Object.fromEntries(swept.pages.map((page) => [page.slug, page]));
      // Compared all the same: hashes decide, and the hashless Reference has
      // no baseline to diff against.
      expect(bySlug.unfetched.refs.map((ref) => [ref.status, ref.notCompared])).toEqual([
        ["fresh", undefined],
        ["unknown", undefined],
        ["broken", undefined],
      ]);
      expect(bySlug.unfetched.placement).toEqual({ trunk: "main", newer: [], shallow: [], incomplete: false });
      expect(bySlug.placed.state).toBe("fresh");

      const live = await checkDriftForPaths(target, ["src/auth.ts"], { git: spy.git });
      expect(live).toMatchObject({ ok: true, checkoutBehind: 0, pages: [{ slug: "unfetched", state: "broken" }] });

      const hits = await capabilitySearchHits(cwd, wikiDir, "check that a user can sign in", { git: spy.git });
      expect(hits).toEqual([
        expect.objectContaining({ symbol: "login", checkoutBehind: false, driftState: "fresh" }),
      ]);

      const repairs = await proposeRepairsForPage("unfetched", target, { git: spy.git });
      expect(repairs?.repairs.map((repair) => repair.refIndex)).toEqual([2]);

      // Lag reads the absent anchor as it always has: off-line, in the same
      // words, with the same revalidate-or-regenerate advice. The
      // fetch-then-confirm reading is P5.2's.
      const offLine = lagUnknown("off-line", { anchor: absent, trunk: "main", truncated: false });
      expect(offLine.reason).toBe(
        `Anchor ${absent} is not on main's first-parent history. ` +
          "Revalidate or regenerate on main before trusting a Lag number.",
      );
      const lag = await sweptLag(swept, spy.git);
      expect(lag.lag.get("unfetched")).toEqual(offLine);
      expect(lag.lag.get("intact")).toEqual(offLine);
      expect(lag.lag.get("placed")).toMatchObject({ kind: "known", commits: 0 });
      const intact = await readFreshness(target, "intact", intactSource, spy.git);
      expect(intact).toMatchObject({ state: "fresh", lag: offLine.reason, recommended: "revalidate" });

      // The spy saw the placed anchor's diff, in full, and never the absent one.
      expect(spy.history.changedFilesSince).toContain(c3);
      for (const method of ["changedFilesSince", "showFileAtSha", "renamedFilesSince"]) {
        expect(spy.history[method].filter((sha) => sha.startsWith(absent)), method).toEqual([]);
      }
      expect(spy.argv.filter((arg) => arg.includes(absent))).toEqual([]);
      expect(await packCount(cwd)).toBe(packs);
    },
  );

  it("in-repo, a feature branch over a stale local main: numeric Lag labelled with the Tracking ref", async () => {
    const cwd = await freshClone();
    await scratchGit(cwd, "checkout", "--quiet", "-b", "feature", c2);
    await commit(cwd, { "src/feature.ts": "export const f = 1;\n" }, "feature work", T + 6);
    await scratchGit(cwd, "branch", "--quiet", "-f", "main", c1);
    const source = await pageSource("sessions", stamp(c2), [
      { kind: "symbol", path: "src/session.ts", symbol: "refresh", hashed: SESSION },
    ]);
    const wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "sessions.mdx"), source, "utf8");
    const target: WikiTarget = { cwd, wikiDir };

    const swept = await sweepDrift({ target, selection: { kind: "all" } });
    if (!swept.ok) throw new Error(swept.message);
    expect(swept.placement.facts).toMatchObject({
      shape: { kind: "in-repo" },
      local: { tip: c1 },
      basis: { kind: "tracking", ref: "origin/main", tip: c3 },
    });
    expect(swept.pages.map((page) => page.state)).toEqual(["fresh"]);

    // c3 moved src/session.ts: one trunk commit since the anchor, counted on
    // origin/main though the local main is older than the anchor itself.
    const lag = await sweptLag(swept);
    expect(lag.lag.get("sessions")).toMatchObject({ kind: "known", commits: 1 });
    expect(lag.reading).toMatchObject({
      ref: "origin/main",
      label: `origin/main@${c3.slice(0, 12)}`,
      local: { tip: c1 },
      tracking: { trackingRef: "origin/main", trackingOnly: 2, localOnly: 0 },
      facts: [],
    });
    expect(await readFreshness(target, "sessions", source)).toMatchObject({ state: "fresh", lagCommits: 1 });
  });

  it("in-repo, no local main: numeric Lag on origin/main, which says there is no local trunk", async () => {
    const cwd = await freshClone();
    await scratchGit(cwd, "checkout", "--quiet", "--detach");
    await scratchGit(cwd, "branch", "--quiet", "-D", "main");
    const source = await pageSource("audits", stamp(c1), [
      { kind: "symbol", path: "src/auth.ts", symbol: "login", hashed: AUTH },
    ]);
    const wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "audits.mdx"), source, "utf8");
    const target: WikiTarget = { cwd, wikiDir };

    const swept = await sweepDrift({ target, selection: { kind: "all" } });
    if (!swept.ok) throw new Error(swept.message);
    expect(swept.placement.facts).toMatchObject({ local: null, basis: { kind: "tracking", ref: "origin/main" } });

    // Nothing since c1 touched src/auth.ts.
    const lag = await sweptLag(swept);
    expect(lag.lag.get("audits")).toMatchObject({ kind: "known", commits: 0 });
    expect(lag.reading).toMatchObject({
      label: `origin/main@${c3.slice(0, 12)}`,
      local: null,
      tracking: null,
      facts: ["no local main"],
    });
    expect(await readFreshness(target, "audits", source)).toMatchObject({ lagCommits: 0 });
  });

  it("in-repo squash: an anchor squashed away reads today's off-trunk Lag, reflog-only or unreachable", async () => {
    // Written on a topic branch, then squash-merged into main and the branch
    // deleted: the anchor is on no first-parent line, held only by HEAD's reflog.
    const cwd = await freshClone();
    await scratchGit(cwd, "checkout", "--quiet", "-b", "topic");
    const topic = await commit(cwd, { "src/audit.ts": `${AUDIT}// topic\n` }, "topic", T + 7);
    await scratchGit(cwd, "checkout", "--quiet", "main");
    await scratchGit(cwd, "merge", "--quiet", "--squash", "topic");
    const squash = await commit(cwd, {}, "squash topic", T + 8);
    await scratchGit(cwd, "branch", "--quiet", "-D", "topic");
    const anchor = stamp(topic);
    const source = await pageSource("squashed", anchor, [
      { kind: "symbol", path: "src/audit.ts", symbol: "audit", hashed: AUDIT },
    ]);
    const wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(wikiDir, "squashed.mdx"), source, "utf8");
    const target: WikiTarget = { cwd, wikiDir };

    // ADR-0040's recovery, byte for byte: the words and the advice Lag has
    // always given an anchor off the trunk.
    const offLine = lagUnknown("off-line", { anchor, trunk: "main", truncated: false });
    expect(offLine.reason).toBe(
      `Anchor ${anchor} is not on main's first-parent history. ` +
        "Revalidate or regenerate on main before trusting a Lag number.",
    );

    const read = async (placed: object) => {
      _resetPlacementMemoForTests();
      _resetTrunkOrderCacheForTests();
      const swept = await sweepDrift({ target, selection: { kind: "all" } });
      if (!swept.ok) throw new Error(swept.message);
      expect(swept.placement.facts).toMatchObject({
        shape: { kind: "in-repo" },
        local: { tip: squash },
        basis: { kind: "local", ref: "main", tip: squash },
      });
      expect((await swept.placement.place([anchor])).get(anchor)).toEqual(placed);
      expect(swept.pages.map((page) => page.state)).toEqual(["fresh"]);
      const lag = await sweptLag(swept);
      expect(lag.lag.get("squashed")).toEqual(offLine);
      expect(await readFreshness(target, "squashed", source)).toMatchObject({
        state: "fresh",
        lag: offLine.reason,
        recommended: "revalidate",
      });
    };

    await read({ class: "off-line", full: topic });

    // Once the reflog expires the commit is unreachable, which the in-repo
    // shape proves off-trunk: the same reading, in the same words.
    await scratchGit(cwd, "reflog", "expire", "--expire=now", "--all");
    await read({ class: "absent", proof: "in-repo" });
  });

  it("no trunk in the W shape: a hashless Reference is still compared", async () => {
    // Neither main nor master, no remote and no policy: no Trunk basis at all.
    const cwd = join(scratch.dir, "trunkless");
    await scratchGit(scratch.dir, "init", "--quiet", "--initial-branch=trunk-x", cwd);
    const t1 = await commit(cwd, { "src/auth.ts": AUTH, "src/audit.ts": AUDIT }, "t1", T + 5);
    const wikiDir = await wikiRepository({
      drifting: await pageSource("drifting", stamp(t1), [{ kind: "file", path: "src/auth.ts" }]),
      steady: await pageSource("steady", stamp(t1), [{ kind: "file", path: "src/audit.ts" }]),
    });
    await writeFile(join(cwd, "src", "auth.ts"), `${AUTH}// touched\n`, "utf8");
    const target: WikiTarget = { cwd, wikiDir };
    const spy = spyingGit();

    const swept = await sweepDrift({ target, selection: { kind: "all" }, git: spy.git });
    if (!swept.ok) throw new Error(swept.message);
    expect(swept.placement.facts.basis).toBeNull();
    expect(swept.placement.facts.configError).not.toBeNull();
    expect(swept.placement.facts.shape.kind).toBe("wiki-repository");
    expect(swept.pages.map((page) => [page.slug, page.state, page.placement.incomplete])).toEqual([
      ["drifting", "stale", false],
      ["steady", "fresh", false],
    ]);
    // Placed off-line with no basis, so the baseline reached git in full.
    expect(spy.history.changedFilesSince).toContain(t1);

    expect(await checkDriftForPaths(target, ["src/auth.ts"], { git: spy.git })).toMatchObject({
      ok: true,
      checkoutBehind: 0,
      pages: [{ slug: "drifting", state: "stale" }],
    });

    // Only Lag says there is no trunk, in the words it always used.
    const noTrunk = lagUnknown("no-trunk", { configError: null });
    const lag = await sweptLag(swept, spy.git);
    expect(lag).toMatchObject({ order: null, basis: null, failure: noTrunk, reading: null });
    expect([...lag.lag.values()]).toEqual([noTrunk, noTrunk]);
  });
});
