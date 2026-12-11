import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { GIT_TIMED_OUT } from "@/lib/git-internal";
import { createFakeGit } from "@/test/fake-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { stampingGit } from "@/test/stamping-git";
import { withStructuralChange } from "./commit";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import { fixedPlacement } from "@/test/fixed-placement";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartBody, stateChartPage, VALID_MODEL, withModel } from "@/test/state-chart-page";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { unwrapUnresolvedTitleOnlyCrossLinks } from "@/lib/wiki/store/crosslinks";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";
import { PageRevisionConflict } from "./publication-errors";
import type { RoutingMap } from "@/lib/wiki/store/routing-map";
import {
  checkAcceptance,
  checkDraftAcceptance,
  openWikiTransaction,
  prepare,
  prepareStructural,
  preparedAttestation,
  publish,
  resolveAnchor,
  PUBLICATION_POLICY,
  type AcceptanceRules,
  type PageIdentity,
  type PreparedPage,
  type PublicationIntent,
  type PublicationIntentKind,
  type StructuralIdentity,
} from "./publication";

const IDENTITY: PageIdentity = {
  id: "01TESTTESTTESTTESTTESTTEST",
  provenance: "outline",
  parent: null,
  role: null,
  generatedBy: { agent_id: "fake", version: "1.0" },
};

/** What a structural writer names when it mints an Area or a Category. */
const STRUCTURAL: StructuralIdentity = { id: IDENTITY.id, purpose: "Groups the login Pages." };

const draft = (input: {
  title?: string;
  type?: string;
  body?: string;
  extra?: Record<string, string>;
}) =>
  [
    "---",
    `title: ${input.title ?? "Login handling"}`,
    `type: ${input.type ?? "module"}`,
    ...Object.entries(input.extra ?? {}).map(([k, v]) => `${k}: ${v}`),
    "references: []",
    "---",
    "",
    `# ${input.title ?? "Login handling"}`,
    "",
    input.body ?? "Prose that is long enough to read as a real page.",
    "",
  ].join("\n");

describe("Publication", () => {
  let cwd: string;
  let wikiDir: string;
  /** An ordinary clone: HEAD on main, pushed, so I2 accepts it. */
  let git: GitPort;
  let head: string;
  /** What a stamping write records for {@link head}. */
  let stamp: string;

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    cwd = await scratchDir("codewiki-publication-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    ({ git, head, stamp } = stampingGit({ cwd }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  });

  /** A create by default: no Page on disk to judge the write against. */
  const prepared = async (
    intent: PublicationIntent,
    source: string,
    overrides: Partial<Parameters<typeof prepare>[0]> = {},
  ) => prepare({ intent, source, cwd, wikiDir, git, authority: "human", prior: null, ...overrides });

  /**
   * An update of the Page at `login-handling` whose bytes on disk are `source`
   * itself, the candidate's own starting point (Monotone capture).
   */
  const updated = async (
    intent: PublicationIntent,
    source: string,
    overrides: Partial<Parameters<typeof prepare>[0]> = {},
  ) => prepared(intent, source, { slug: "login-handling", prior: source, ...overrides });

  const frontmatterOf = (source: string) => splitPage(source)!.frontmatter;
  const rawOf = (source: string) => splitPage(source)!.data;

  /* ---------------------------------------------------------------------- */

  describe("the write-intent truth table", () => {
    // The table *is* the specification. Asserting it literally means a policy
    // drift fails here rather than shipping a Page with the wrong evidence.
    const EXPECTED: Record<
      PublicationIntentKind,
      [
        capturesAnchor: boolean,
        capture: string,
        verified: string,
        gate: boolean,
        accept: string,
        stateCharts: AcceptanceRules["stateCharts"],
        rebuild: string,
        stampsLocation: boolean,
      ]
    > = {
      generate: [true, "lenient", "clear", true, "TCSXWF first", "authored", "best-effort", false],
      "regen-in-place": [true, "lenient", "clear", true, "TCSXWF first", "authored", "best-effort", false],
      reformat: [true, "lenient", "clear", true, "CSXW first", "authored", "best-effort", false],
      "direct-create": [true, "lenient", "clear", true, "TCSXW accumulate", "authored", "best-effort", false],
      "direct-update": [true, "lenient", "clear", true, "TCSXW accumulate", "authored", "best-effort", false],
      refresh: [true, "strict", "clear", true, "CX accumulate", "authored", "best-effort", false],
      revalidate: [true, "strict", "stamp", true, "CX accumulate", "carried", "best-effort", false],
      "repair-anchor": [false, "none", "preserve", false, "", "carried", "awaited", true],
      "link-rebind": [false, "none", "preserve", true, "", "carried", "best-effort", false],
      "area-jurisdiction": [true, "lenient", "clear", true, "", "carried", "awaited", false],
      "category-create": [true, "none", "clear", true, "", "carried", "awaited", false],
      "structural-move": [false, "none", "preserve", false, "", "carried", "awaited", false],
    };

    /** A row's authoring rules, spelled as letters, then its error mode. */
    const rulesOf = (rules: AcceptanceRules): string => {
      const letters =
        (rules.title ? "T" : "") +
        (rules.completeness ? "C" : "") +
        (rules.structure ? "S" : "") +
        (rules.crossLinks ? "X" : "") +
        (rules.codeWrappedCitations ? "W" : "") +
        (rules.citedFiles ? "F" : "");
      return letters ? `${letters} ${rules.errors}` : "";
    };

    it.each(Object.entries(EXPECTED))(
      "%s",
      (kind, [capturesAnchor, capture, verified, gate, accept, stateCharts, rebuild, stampsLocation]) => {
        const { accept: rules, ...policy } = PUBLICATION_POLICY[kind as PublicationIntentKind];
        expect({ ...policy, accept: rulesOf(rules), stateCharts: rules.stateCharts }).toEqual({
          capturesAnchor,
          capture,
          verified,
          gate,
          accept,
          stateCharts,
          rebuild,
          stampsLocation,
        });
      },
    );

    it("only holds a gated intent to authoring rules", () => {
      // The rules sit on top of the renderability gate, never in place of it.
      for (const [kind, policy] of Object.entries(PUBLICATION_POLICY)) {
        if (rulesOf(policy.accept)) expect(policy.gate, kind).toBe(true);
      }
    });

    it("covers every intent kind exactly once", () => {
      expect(Object.keys(PUBLICATION_POLICY).sort()).toEqual(
        Object.keys(EXPECTED).sort(),
      );
    });

    it("only ever gates or captures on an intent that also anchors", () => {
      // Not a restatement of the rows: it is the invariant they encode — an
      // intent that re-captures evidence is asserting freshness, and asserting
      // freshness without advancing the anchor is the stale-baseline bug.
      for (const policy of Object.values(PUBLICATION_POLICY)) {
        if (policy.capture !== "none") expect(policy.capturesAnchor).toBe(true);
      }
    });

    it("only ever stamps a Location commit on an intent that moves no other evidence", () => {
      // A Location commit is placement-only. It never moves the Freshness
      // anchor, a hash or an attestation, so COD-140's carried hash stands
      // beside it.
      for (const [kind, policy] of Object.entries(PUBLICATION_POLICY)) {
        if (!policy.stampsLocation) continue;
        expect([policy.capturesAnchor, policy.capture, policy.verified], kind).toEqual([
          false,
          "none",
          "preserve",
        ]);
      }
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("stamping", () => {
    it("overwrites the identity and freshness fields an Agent supplied", async () => {
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({
          extra: {
            id: "AGENT_INVENTED_ID",
            provenance: "direct",
            generated_at_sha: "9999999",
            role: "area",
          },
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const fm = frontmatterOf(result.page.source);
      expect(fm.id).toBe(IDENTITY.id);
      expect(fm.provenance).toBe("outline");
      expect(fm.generated_at_sha).toBe(stamp);
      expect(fm.generated_by).toEqual({ agent_id: "fake", version: "1.0" });
      // An Agent cannot mint structural Area status by emitting a role.
      expect(rawOf(result.page.source).role).toBeUndefined();
    });

    it("clears a stale Revalidation attestation when the body is replaced", async () => {
      const result = await updated(
        { kind: "regen-in-place", identity: IDENTITY },
        draft({
          extra: {
            generated_at_sha: "old1234",
            verified_at_sha: "old1234",
            verified_at: "2026-01-01T00:00:00.000Z",
            verified_by: "human",
            verified_source_clean: "true",
          },
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.verified_at_sha).toBeUndefined();
      expect(raw.verified_at).toBeUndefined();
      expect(raw.verified_by).toBeUndefined();
      expect(raw.verified_source_clean).toBeUndefined();
    });

    it("states a content role explicitly only where absence would infer Area", async () => {
      // An unstamped `overview` infers `area`, so a content overview has to
      // say so; every other lens leaves the default implicit.
      const overview = await prepared(
        { kind: "generate", identity: { ...IDENTITY, role: "content" } },
        draft({ type: "overview" }),
      );
      const moduleLens = await prepared(
        { kind: "generate", identity: { ...IDENTITY, role: "content" } },
        draft({ type: "module" }),
      );

      expect(overview.ok && rawOf(overview.page.source).role).toBe("content");
      expect(moduleLens.ok && rawOf(moduleLens.page.source).role).toBeUndefined();
    });

    it("keeps a structural role that the flow asserts, and clears one it retracts", async () => {
      const area = await prepared(
        { kind: "generate", identity: { ...IDENTITY, role: "area" } },
        draft({ type: "overview" }),
      );
      expect(area.ok && rawOf(area.page.source).role).toBe("area");

      const category = await prepared(
        { kind: "generate", identity: { ...IDENTITY, role: "category" } },
        draft({ type: "module" }),
      );
      expect(category.ok && rawOf(category.page.source).role).toBe("category");

      const cleared = await prepared(
        { kind: "generate", identity: { ...IDENTITY, role: null } },
        draft({ type: "module", extra: { role: "area" } }),
      );
      expect(cleared.ok && rawOf(cleared.page.source).role).toBeUndefined();
    });

    it("files a Page under its parent, and roots it when the flow says none", async () => {
      const child = await prepared(
        { kind: "generate", identity: { ...IDENTITY, parent: "01PARENT" } },
        draft({}),
      );
      expect(child.ok && rawOf(child.page.source).parent).toBe("01PARENT");

      const rooted = await prepared(
        { kind: "generate", identity: { ...IDENTITY, parent: null } },
        draft({ extra: { parent: "01STALE" } }),
      );
      expect(rooted.ok && rawOf(rooted.page.source).parent).toBeUndefined();
    });

    it("stamps direct authoring's own attribution, not a caller's", async () => {
      const result = await prepared(
        { kind: "direct-create", id: IDENTITY.id, parent: null },
        draft({ extra: { generated_by: "{ agent_id: sneaky, version: 9 }" } }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const fm = frontmatterOf(result.page.source);
      expect(fm.provenance).toBe("direct");
      expect(fm.generated_by).toEqual({ agent_id: "direct", version: null });
    });

    it("credits the refresh Agent for new prose without touching identity", async () => {
      const result = await updated(
        {
          kind: "refresh",
          generatedBy: { agent_id: "claude", version: "2.1" },
        },
        draft({
          extra: {
            id: IDENTITY.id,
            parent: "01PARENT",
            provenance: "outline",
            generated_at_sha: "old1234",
            verified_at_sha: "old1234",
          },
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.generated_by).toEqual({ agent_id: "claude", version: "2.1" });
      expect(raw.generated_at_sha).toBe(stamp);
      expect(raw.parent).toBe("01PARENT");
      // New prose retires the old attestation.
      expect(raw.verified_at_sha).toBeUndefined();
    });

    it("moves only the verification stamp on a Revalidation", async () => {
      // Revalidation changes evidence, not prose authorship — so the generation
      // stamp and its attribution must survive untouched.
      const result = await updated(
        { kind: "revalidate", authority: "human" },
        draft({
          extra: {
            id: IDENTITY.id,
            generated_at_sha: "old1234",
            generated_at: "2026-01-01T00:00:00.000Z",
            generated_by: '{ agent_id: claude, version: "2.1" }',
          },
        }),
        { now: () => new Date("2026-08-15T10:00:00.000Z") },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.generated_at_sha).toBe("old1234");
      expect(raw.generated_at).toBe("2026-01-01T00:00:00.000Z");
      expect(raw.generated_by).toEqual({ agent_id: "claude", version: "2.1" });
      expect(raw.verified_at_sha).toBe(stamp);
      expect(raw.verified_at).toBe("2026-08-15T10:00:00.000Z");
      expect(raw.verified_by).toBe("human");
      // The fake declares no dirty files, so the source is not vouched clean.
      expect(raw.verified_source_clean).toBe(false);
    });

    it("records a clean working tree on the attestation when git vouches for one", async () => {
      const clean = stampingGit({ cwd, dirtyFiles: [] }).git;

      const result = await updated(
        { kind: "revalidate", authority: "direct" },
        draft({ extra: { id: IDENTITY.id, generated_at_sha: "old1234" } }),
        { git: clean },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(rawOf(result.page.source).verified_source_clean).toBe(true);
      expect(preparedAttestation(result.page)).toEqual({
        verifiedAtSha: stamp,
        sourceClean: true,
      });
    });

    describe("leaves the wiki's own files out of the clean check", () => {
      /**
       * Revalidate the Page at `login-handling` in a clone whose `dirtyFiles` are
       * `dirty`, returning whether the attestation vouched the source clean.
       * The Page's evidence is HEAD itself, which every shape accepts: a Wiki
       * repository refuses a value its clone lacks.
       */
      const sourceCleanWith = async (
        dirty: string[],
        fixture: Omit<Parameters<typeof stampingGit>[0], "cwd" | "dirtyFiles"> = {},
        at: { cwd?: string; wikiDir?: string } = {},
      ) => {
        const w = stampingGit({ cwd, dirtyFiles: dirty, ...fixture });
        const result = await updated(
          { kind: "revalidate", authority: "human" },
          draft({ extra: { id: IDENTITY.id, generated_at_sha: w.stamp } }),
          { git: w.git, ...at },
        );
        if (!result.ok) throw new Error(`refused ${result.code}: ${result.errors.join(" ")}`);
        const recorded = rawOf(result.page.source).verified_source_clean;
        expect(preparedAttestation(result.page)?.sourceClean).toBe(recorded);
        return { clean: recorded, page: result.page };
      };

      it("in-repo, a dirty Page under the wiki dir leaves the source clean", async () => {
        // The Page being revalidated, and the Routing map a write rebuilds.
        const { clean, page } = await sourceCleanWith([
          ".codewiki/login-handling.mdx",
          ".codewiki/index.json",
        ]);
        expect(clean).toBe(true);
        // The in-repo shape records no code.root: this is that shape.
        expect(page.policyWrites.codeRoot).toBeUndefined();
      });

      it("in-repo, a dirty path anywhere else is still unclean", async () => {
        for (const dirty of [
          ["src/login.ts"],
          [".codewiki/login-handling.mdx", "src/login.ts"],
          // Sharing the wiki dir's name or prefix is not being beneath it.
          [".codewiki-notes/todo.md"],
          ["docs/.codewiki/page.mdx"],
        ]) {
          expect((await sourceCleanWith(dirty)).clean, dirty.join(", ")).toBe(false);
        }
      });

      it("reads the wiki dir from the shape, relative to the top level git prints paths against", async () => {
        // The source root is a package below the top level. The wiki dir's
        // path relative to it is `.codewiki`, which the diff never prints.
        // Long-form, as git prints it, so the fake finds it in the work tree.
        const app = join(realpathSync.native(cwd), "app");
        const appWiki = join(app, ".codewiki");
        await mkdir(appWiki, { recursive: true });
        const at = { cwd: app, wikiDir: appWiki };

        expect((await sourceCleanWith(["app/.codewiki/login-handling.mdx"], {}, at)).clean).toBe(true);
        expect((await sourceCleanWith([".codewiki/login-handling.mdx"], {}, at)).clean).toBe(false);
      });

      it("folds case where the filesystem does: git prints the index's spelling", async () => {
        // The wiki dir on disk is `.codewiki`; an index that added its Pages
        // under another case prints `.CodeWiki`, one directory on a volume
        // that folds case and two where none does.
        const { clean } = await sourceCleanWith([".CodeWiki/login-handling.mdx"]);
        expect(clean).toBe(process.platform === "win32" || process.platform === "darwin");
      });

      it("in a Wiki repository held as a submodule, its gitlink is the wiki's, not source", async () => {
        // C's diff lists the submodule's path once the wiki's checkout moves
        // or is dirty; the wiki dir sits beneath it.
        const wiki = join(cwd, "wiki", ".codewiki");
        await mkdir(wiki, { recursive: true });
        const submodule = { gitlinks: ["wiki"] };

        const { clean, page } = await sourceCleanWith(["wiki"], submodule, { wikiDir: wiki });
        expect(clean).toBe(true);
        // A Wiki repository's first human stamp records code.root: this is that shape.
        expect(page.policyWrites.codeRoot).toBeDefined();

        expect((await sourceCleanWith(["wiki", "src/login.ts"], submodule, { wikiDir: wiki })).clean).toBe(
          false,
        );
      });

      it("in a Wiki repository C ignores, nothing is left out: the shape decides, not the path", async () => {
        // Pages C still tracks under an ignored wiki dir (added before the
        // rule, or forced) show in its diff. Only the in-repo shape and a
        // gitlink leave a root out, never the wiki dir's path as such.
        const { clean, page } = await sourceCleanWith([".codewiki/login-handling.mdx"], {
          ignored: [".codewiki/"],
        });
        expect(page.policyWrites.codeRoot).toBeDefined();
        expect(clean).toBe(false);
      });
    });

    it("carries attested evidence untouched when re-anchoring a Reference", async () => {
      // A repair changes where a Reference points, and asserts nothing new
      // about freshness — no anchor, no capture, no attestation change. The
      // default fixture is the in-repo shape, which stamps no Location commit.
      const result = await updated(
        { kind: "repair-anchor", refIndex: 0 },
        draft({
          extra: {
            id: IDENTITY.id,
            generated_at_sha: "old1234",
            verified_at_sha: "old1234",
            verified_by: "human",
          },
        }).replace("references: []", "references:\n  - kind: file\n    path: src/login.ts"),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.generated_at_sha).toBe("old1234");
      expect(raw.verified_at_sha).toBe("old1234");
      expect(raw.verified_by).toBe("human");
      expect(preparedAttestation(result.page)).toEqual({
        verifiedAtSha: "old1234",
        sourceClean: false,
      });
      expect(result.page.locatedAt).toBeNull();
      expect(raw.references).toEqual([{ kind: "file", path: "src/login.ts" }]);
    });

    it("preserves identity and forest position on a direct update", async () => {
      const result = await updated(
        { kind: "direct-update", id: IDENTITY.id },
        draft({
          extra: {
            id: IDENTITY.id,
            parent: "01PARENT",
            provenance: "agent-expand",
            role: "category",
            generated_at_sha: "old1234",
          },
        }),
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      // Origin, forest position and role are Consolidation's to change.
      expect(raw.parent).toBe("01PARENT");
      expect(raw.provenance).toBe("agent-expand");
      expect(raw.role).toBe("category");
      expect(raw.generated_at_sha).toBe(stamp);
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("the Freshness anchor (I2)", () => {
    it("stamps HEAD on origin/main's first-parent line, twelve characters", async () => {
      const result = await resolveAnchor({
        cwd,
        wikiDir,
        git,
        authority: "human",
        now: () => new Date("2026-09-25T09:00:00.000Z"),
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.anchor).toEqual({
        sha: stamp,
        full: head,
        at: "2026-09-25T09:00:00.000Z",
        trunk: "main",
        ref: "origin/main",
        policyWrites: { trunk: "main" },
      });
      expect(result.anchor.sha).toHaveLength(12);
      // The placement that verified it comes back for the caller to reuse.
      expect(result.placement.facts.head).toBe(head);
    });

    it("refuses an unpushed local-main commit until it is pushed and fetched", async () => {
      const unpushed = stampingGit({ cwd, unpushed: true });

      const result = await resolveAnchor({ cwd, wikiDir, git: unpushed.git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(`HEAD (${unpushed.stamp}) is on local main but not on origin/main`);
      expect(result.errors[0]).toContain("push it, fetch, and retry");
      // Not the branch wording: HEAD is on the trunk, just not yet the surviving one.
      expect(result.errors[0]).not.toContain("branch");
    });

    it("refuses a write from a branch, naming it and the line it missed", async () => {
      const onBranch = stampingGit({ cwd, branch: "feature/login" });

      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        git: onBranch.git,
      });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      if (result.ok) return;
      expect(result.errors[0]).toContain('HEAD is on branch "feature/login"');
      expect(result.errors[0]).toContain('first-parent history of origin/main (trunk "main")');
      expect(result.errors[0]).toContain("Merge to main first");
    });

    it("names a detached HEAD by its sha and says how to check out the trunk", async () => {
      const detached = stampingGit({ cwd, detached: true });

      const result = await resolveAnchor({ cwd, wikiDir, git: detached.git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(`HEAD is detached at ${detached.stamp}`);
      expect(result.errors[0]).toContain("git switch --detach origin/main");
      expect(result.errors[0]).not.toContain("branch");
    });

    it("claims neither a branch nor a detached HEAD when git cannot name the branch", async () => {
      const onBranch = stampingGit({ cwd, branch: "feature/login" });
      const git: GitPort = { ...onBranch.git, currentBranch: async () => GIT_TIMED_OUT };

      const result = await resolveAnchor({ cwd, wikiDir, git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(
        `HEAD (${onBranch.stamp}) is not on the first-parent history of origin/main`,
      );
      expect(result.errors[0]).toContain("git timed out naming the branch it is on");
      expect(result.errors[0]).not.toContain("detached at");
      expect(result.errors[0]).toContain("Merge to main first");
      expect(result.errors[0]).toContain("git switch --detach origin/main");
    });

    it("accepts a HEAD detached at origin/main over a stale local main", async () => {
      // origin/main is one commit ahead of local main, and HEAD sits on it
      // detached: exactly where `git switch --detach origin/main` leaves you.
      const { line } = stampingGit({ cwd, extraCommits: 1 });
      const [tip, behind] = line;
      const stale = createFakeGit({
        graph: {
          commits: [
            { sha: behind, parents: [] },
            { sha: tip, parents: [behind] },
          ],
          refs: { "refs/heads/main": behind, "refs/remotes/origin/main": tip },
          head: tip,
          gitVersion: "2.45.0",
          workTree: { toplevel: await realpath(cwd) },
        },
      });

      const result = await resolveAnchor({ cwd, wikiDir, git: stale, authority: "human" });

      expect(result).toMatchObject({
        ok: true,
        anchor: { sha: tip.slice(0, 12), full: tip, trunk: "main", ref: "origin/main" },
      });
    });

    it("measures on the local line when the clone has no Tracking ref", async () => {
      // A commit on local main that no remote holds: refused wherever a
      // Tracking ref exists, but here local main is the only line there is.
      const localOnly = stampingGit({ cwd, noTracking: true, unpushed: true });

      const result = await resolveAnchor({ cwd, wikiDir, git: localOnly.git, authority: "human" });

      expect(result).toMatchObject({
        ok: true,
        anchor: { sha: localOnly.stamp, trunk: "main", ref: "main" },
      });

      const offLocal = stampingGit({ cwd, noTracking: true, branch: "spike" });
      const refused = await resolveAnchor({ cwd, wikiDir, git: offLocal.git, authority: "human" });
      expect(refused).toMatchObject({ ok: false, code: "off-trunk" });
      if (refused.ok) return;
      expect(refused.errors[0]).toContain('first-parent history of main (trunk "main")');
    });

    it("separates 'cannot answer' from 'off trunk'", async () => {
      const noRepo = createFakeGit({});

      const result = await resolveAnchor({ cwd, wikiDir, git: noRepo, authority: "human" });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("anchor-unavailable");
      expect(result.errors[0]).toContain("not a git repository");
    });

    it.each([
      ["the trunk tips", ["refTips"], "Cannot read the tips of trunk"],
      ["the first-parent lines", ["firstParentLine"], "Cannot read the first-parent history"],
      ["the wiki dir's shape", ["isIgnored"], "Git could not say where the wiki dir sits"],
    ] as const)(
      "retries, rather than refuses, when git times out reading %s",
      async (_what, timeouts, wording) => {
        const slow = stampingGit({ cwd, timeouts: [...timeouts] });

        const result = await resolveAnchor({ cwd, wikiDir, git: slow.git, authority: "human" });

        expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
        if (result.ok) return;
        expect(result.errors[0]).toContain(wording);
        expect(result.errors[0]).toContain("git timed out");
      },
    );

    it("says there is nothing to push when HEAD is merged into origin/main off its line", async () => {
      // origin/main is a merge M = [T, X]; local main is X, behind it, and
      // HEAD is X: in origin/main's history, but only as a second parent.
      const r = "1".repeat(40);
      const t = "2".repeat(40);
      const x = "3".repeat(40);
      const m = "4".repeat(40);
      const merged = createFakeGit({
        graph: {
          commits: [
            { sha: r, parents: [] },
            { sha: t, parents: [r] },
            { sha: x, parents: [r] },
            { sha: m, parents: [t, x] },
          ],
          refs: { "refs/heads/main": x, "refs/remotes/origin/main": m },
          head: x,
          gitVersion: "2.45.0",
          workTree: { toplevel: await realpath(cwd) },
        },
      });

      const result = await resolveAnchor({ cwd, wikiDir, git: merged, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(`HEAD (${x.slice(0, 12)}) is in origin/main's history`);
      expect(result.errors[0]).toContain("nothing to push");
      expect(result.errors[0]).toContain("git switch --detach origin/main");
      expect(result.errors[0]).not.toContain("push it");
    });

    /**
     * "Could not tell whether there is a Tracking ref" is not "there is none"
     * (I2): read as none, the local line would be chosen and an
     * unpushed commit stamped with its detected trunk queued to persist.
     */
    describe("refuses, retryably, when git cannot settle the Tracking ref", () => {
      it("refuses an unpushed HEAD instead of verifying it on local main", async () => {
        const slow = stampingGit({ cwd, unpushed: true, timeouts: ["trackingRef"] });

        const result = await resolveAnchor({ cwd, wikiDir, git: slow.git, authority: "human" });

        expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
        if (result.ok) return;
        expect(result.errors[0]).toContain('whether trunk "main" has a Tracking ref');
        expect(result.errors[0]).toContain("git timed out");
        expect(result.errors[0]).toContain("Retry.");
        await expect(readFile(join(wikiDir, "policy.json"), "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      });

      it("refuses under CODEWIKI_TRUNK_REMOTE too, where the override is the only candidate", async () => {
        vi.stubEnv(TRUNK_REMOTE_ENV, "origin");
        const slow = stampingGit({ cwd, unpushed: true, timeouts: ["trackingRef"] });

        const result = await resolveAnchor({ cwd, wikiDir, git: slow.git, authority: "human" });

        expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
      });

      it("calls a declared trunk it could not check unavailable, not misconfigured", async () => {
        await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");
        const { line } = stampingGit({ cwd });
        const tip = line[0];
        const trackingOnly = createFakeGit({
          graph: {
            commits: [{ sha: tip, parents: [] }],
            refs: { "refs/remotes/origin/main": tip },
            head: tip,
            gitVersion: "2.45.0",
            workTree: { toplevel: await realpath(cwd) },
            timeouts: ["trackingRef"],
          },
        });

        const result = await resolveAnchor({ cwd, wikiDir, git: trackingOnly, authority: "human" });

        expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
        if (result.ok) return;
        expect(result.errors[0]).toContain("Retry.");
        expect(result.errors[0]).not.toContain("correct the policy");
      });

      it("refuses when the Tracking ref vanishes between its probe and its tip", async () => {
        const base = stampingGit({ cwd, unpushed: true });
        const pruned: GitPort = {
          ...base.git,
          async refTips(at, refs) {
            const tips = await base.git.refTips(at, refs);
            if (!tips.ok) return tips;
            const left = new Map(tips.value);
            left.delete("refs/remotes/origin/main");
            return { ok: true, value: left };
          },
        };

        const result = await resolveAnchor({ cwd, wikiDir, git: pruned, authority: "human" });

        expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
        if (result.ok) return;
        expect(result.errors[0]).toContain("refs/remotes/origin/main disappeared");
      });
    });

    it("calls a wiki dir at the code repository's own top level a configuration error", async () => {
      const result = await resolveAnchor({ cwd, wikiDir: cwd, git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors[0]).toContain("The wiki dir is the code repository's own top level.");
    });

    it("calls a stale CODEWIKI_TRUNK_REMOTE a configuration error, not off-trunk", async () => {
      vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");

      const result = await resolveAnchor({ cwd, wikiDir, git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(TRUNK_REMOTE_ENV);
      expect(result.errors[0]).toContain("refs/remotes/upstream/main");
      await expect(readFile(join(wikiDir, "policy.json"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("calls a declared trunk the clone lacks a configuration error", async () => {
      await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "gone" }), "utf8");

      const result = await resolveAnchor({ cwd, wikiDir, git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors[0]).toContain('declares trunk "gone"');
    });

    it("says to declare a trunk when none can be found", async () => {
      const develop = stampingGit({ cwd, trunk: { name: "develop", originDefault: null } });

      const result = await resolveAnchor({ cwd, wikiDir, git: develop.git, authority: "human" });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors[0]).toContain("there is no trunk to verify it on");
      expect(result.errors[0]).toContain('Declare one in policy.json (e.g. {"trunk": "develop"})');
    });

    // Reads have resolved the trunk on the Trunk basis since P5.1; stamping
    // now resolves it the same way, so a trunk that exists only as
    // its Tracking ref stamps, and a stale override refuses by name.
    describe("stamps on the Trunk basis the reads already use", () => {
      it("stamps in a clone whose trunk exists only as origin/main", async () => {
        const { line } = stampingGit({ cwd });
        const tip = line[0];
        const trackingOnly = createFakeGit({
          graph: {
            commits: [{ sha: tip, parents: [] }],
            refs: { "refs/remotes/origin/main": tip },
            head: tip,
            gitVersion: "2.45.0",
            workTree: { toplevel: await realpath(cwd) },
          },
        });

        const result = await resolveAnchor({ cwd, wikiDir, git: trackingOnly, authority: "human" });

        expect(result).toMatchObject({
          ok: true,
          anchor: { sha: tip.slice(0, 12), trunk: "main", ref: "origin/main" },
        });
      });

      it("refuses under a stale CODEWIKI_TRUNK_REMOTE, where the local-trunk rule ignored it", async () => {
        vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
        await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ trunk: "main" }), "utf8");

        const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));

        expect(result).toMatchObject({ ok: false, code: "configuration" });
      });
    });

    it("stamps a carried anchor instead of re-reading HEAD", async () => {
      // Grouped generation mints one anchor for a whole group so every Page is
      // stamped with the commit the Agent actually read, even if HEAD moves.
      const minted = await resolveAnchor({
        cwd,
        wikiDir,
        git,
        authority: "human",
        now: () => new Date("2026-08-15T09:00:00.000Z"),
      });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;

      const moved = stampingGit({ cwd, extraCommits: 3 });
      expect(moved.head).not.toBe(head);
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({}),
        { anchor: minted.anchor, git: moved.git },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const fm = frontmatterOf(result.page.source);
      expect(fm.generated_at_sha).toBe(stamp);
      expect(fm.generated_at).toBe("2026-08-15T09:00:00.000Z");
    });
  });

  /* ---------------------------------------------------------------------- */

  /**
   * A Wiki repository's `code.root` is checked before any stamp:
   * a clone it rules out, or cannot be checked against, is refused and
   * nothing is recorded. The wiki dir is ignored by the fake code repository,
   * which is what makes it a Wiki repository.
   */
  describe("the code repository's identity (code.root)", () => {
    const wikiRepository = (opts: { timeouts?: (keyof GitPort)[] } = {}) =>
      stampingGit({ cwd, ignored: [".codewiki/"], ...opts }).git;
    const policyPath = () => join(wikiDir, "policy.json");
    const withPolicy = async (policy: unknown) => {
      const bytes = JSON.stringify(policy);
      await writeFile(policyPath(), bytes, "utf8");
      return bytes;
    };
    /** A full sha no fake here holds. */
    const elsewhere = createHash("sha1").update("publication code.root elsewhere").digest("hex");

    it("refuses an unusable code.root as configuration, leaving policy.json as it was", async () => {
      const bytes = await withPolicy({ trunk: "main", code: { root: "abc1234" } });

      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        git: wikiRepository(),
      });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors[0]).toContain('records an unusable code.root ("abc1234")');
      expect(result.errors[0]).toContain(`code clone at ${cwd}`);
      expect(result.refusal).toBeUndefined();
      expect(await readFile(policyPath(), "utf8")).toBe(bytes);
    });

    it("refuses, retryably, when git cannot finish the check, and records nothing", async () => {
      // On neither line, so only the reachable walk could find it, and that
      // walk times out: the stamp fails closed as a retry, never as accepted.
      const bytes = await withPolicy({ trunk: "main", code: { root: elsewhere } });

      const result = await resolveAnchor({
        cwd,
        wikiDir,
        git: wikiRepository({ timeouts: ["reachableCommits"] }),
        authority: "human",
      });

      expect(result).toMatchObject({ ok: false, code: "anchor-unavailable" });
      if (result.ok) return;
      expect(result.errors[0]).toContain(
        `Cannot verify that ${cwd} is the code repository this wiki records (code.root): git timed out`,
      );
      expect(await readFile(policyPath(), "utf8")).toBe(bytes);
    });

    it("refuses another repository on its identity before its trunk's own configuration error", async () => {
      // A clone of another repository whose trunk has another name: the
      // trunk "trunk" resolves nowhere, and the one error to fix is where
      // CODEWIKI_TARGET points.
      const bytes = await withPolicy({ trunk: "trunk", code: { root: elsewhere } });

      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        git: wikiRepository(),
      });

      expect(result).toMatchObject({ ok: false, code: "configuration" });
      if (result.ok) return;
      expect(result.errors).toEqual([
        expect.stringContaining(`Refusing to anchor this Page: The code clone at ${cwd} is not the code repository`),
      ]);
      expect(result.errors[0]).not.toContain('declares trunk "trunk"');
      expect(await readFile(policyPath(), "utf8")).toBe(bytes);
    });

    it("refuses a carried anchor once the placement it is judged on finds another repository", async () => {
      const minted = await resolveAnchor({ cwd, wikiDir, git, authority: "human" });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;
      const identityError = "CODEWIKI_TARGET (/elsewhere) is not the code repository this wiki documents.";
      const source = draft({ extra: { id: IDENTITY.id } });

      const result = await updated({ kind: "direct-update", id: IDENTITY.id }, source, {
        anchor: minted.anchor,
        // Every value unknown, which I6 alone would let through.
        placement: fixedPlacement(() => ({ class: "unknown", cause: "wrong-repository" }), {
          identityError,
        }),
      });

      expect(result).toEqual({
        ok: false,
        code: "configuration",
        errors: [`Refusing to anchor this Page: ${identityError}`],
      });
    });
  });

  /* ---------------------------------------------------------------------- */

  /**
   * A repair's **Location commit**: prepare derives the shape.
   * In a Wiki repository (here the wiki dir the fake code repository
   * ignores) the repaired Reference is stamped with HEAD after the checks an
   * anchor gets; in the in-repo shape nothing is stamped or checked.
   */
  describe("a repair's Location commit", () => {
    const wikiRepository = (opts: Omit<Parameters<typeof stampingGit>[0], "cwd"> = {}) =>
      stampingGit({ cwd, ignored: [".codewiki/"], ...opts });
    const repair: PublicationIntent = { kind: "repair-anchor", refIndex: 0 };

    /** The Page on disk: its anchor, and the Location commits its two References hold. */
    const onDisk = (anchor: string, located: { first?: string; second?: string } = {}) =>
      [
        "---",
        `id: ${IDENTITY.id}`,
        "title: Login handling",
        "type: module",
        `generated_at_sha: ${anchor}`,
        `verified_at_sha: ${anchor}`,
        "verified_by: human",
        "references:",
        "  - kind: symbol",
        "    path: src/session.ts",
        "    symbol: refresh",
        ...(located.first ? [`    located_at: ${located.first}`] : []),
        "    body_hash: carried-body",
        "    signature_hash: carried-signature",
        "  - kind: file",
        "    path: src/auth.ts",
        ...(located.second ? [`    located_at: ${located.second}`] : []),
        "---",
        "",
        "# Login handling",
        "",
        "Prose that is long enough to read as a real page.",
        "",
      ].join("\n");

    /** The candidate as repair-apply builds it: the bytes on disk, the first Reference re-pointed. */
    const repaired = (prior: string) =>
      prior.replace("    path: src/session.ts", "    path: src/tokens.ts");

    const referencesOf = (source: string) =>
      rawOf(source).references as Array<Record<string, unknown>>;

    it("stamps HEAD, twelve characters, on the repaired Reference alone, carrying every other value", async () => {
      // HEAD is origin/main's tip; the Page was written at the root, and the
      // Reference being repaired was last located there too.
      const w = wikiRepository({ extraCommits: 1 });
      const [head, root] = w.line;
      const prior = onDisk(root.slice(0, 12), { first: root.slice(0, 12) });

      const result = await updated(repair, repaired(prior), { prior, git: w.git });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.page.locatedAt).toBe(head.slice(0, 12));
      const [moved, other] = referencesOf(result.page.source);
      expect(moved).toEqual({
        kind: "symbol",
        path: "src/tokens.ts",
        symbol: "refresh",
        located_at: head.slice(0, 12),
        body_hash: "carried-body",
        signature_hash: "carried-signature",
      });
      expect(other).toEqual({ kind: "file", path: "src/auth.ts" });
      // Placement-only: the anchor and the attestation stay the Page's own.
      const raw = rawOf(result.page.source);
      expect([raw.generated_at_sha, raw.verified_at_sha, raw.verified_by]).toEqual([
        root.slice(0, 12),
        root.slice(0, 12),
        "human",
      ]);
      expect(raw.generated_at).toBeUndefined();
      // The first accepted interactive stamp in a Wiki repository records
      // what it detected, as an anchor's would.
      expect(result.page.policyWrites).toEqual({ trunk: "main", codeRoot: root });
    });

    it("is trunk-checked only in a Wiki repository: refused off-trunk there, carried in-repo", async () => {
      const prior = onDisk("old1234", { first: "0123456789ab" });

      const offTrunk = await updated(repair, repaired(prior), {
        prior,
        git: wikiRepository({ branch: "feature" }).git,
      });
      expect(offTrunk).toMatchObject({ ok: false, code: "off-trunk" });
      if (!offTrunk.ok) {
        expect(offTrunk.errors[0]).toContain('HEAD is on branch "feature"');
        // Worded as what a repair records, with the remedy for it.
        expect(offTrunk.errors[0]).toMatch(/^Refusing to record where this Reference now lives: /);
        expect(offTrunk.errors[0]).toContain(
          "Commit the move, merge it to main, push, fetch, then repair from the trunk.",
        );
        expect(offTrunk.errors[0]).not.toContain("anchor this Page");
      }

      // In-repo, a branch repair stays valid: no trunk check, no
      // stamp, the Location commit the Reference holds is carried, and even
      // values no placement could read are no refusal.
      const inRepo = await updated(repair, repaired(prior), {
        prior,
        git: stampingGit({ cwd, branch: "feature" }).git,
      });
      expect(inRepo.ok).toBe(true);
      if (!inRepo.ok) return;
      expect(inRepo.page.locatedAt).toBeNull();
      expect(inRepo.page.policyWrites).toEqual({});
      expect(referencesOf(inRepo.page.source)[0].located_at).toBe("0123456789ab");
    });

    it("judges the Location stamp against the Page on disk, whatever the candidate holds (I6)", async () => {
      // HEAD is one commit behind origin/main, whose tip the Page on disk
      // records as its second Reference's Location commit. The candidate has
      // lost it; the Page on disk has not.
      const behind = wikiRepository({ extraCommits: 1, behind: 1 });
      const prior = onDisk(behind.stamp, { second: behind.line[0] });
      const candidate = repaired(prior).replace(`\n    located_at: ${behind.line[0]}`, "");
      expect(candidate).not.toContain(behind.line[0]);

      const result = await updated(repair, candidate, { prior, git: behind.git });

      expect(result).toMatchObject({
        ok: false,
        code: "checkout-behind",
        refusal: { code: "checkout-behind", remedy: "pull", values: [behind.line[0]], readAt: null },
      });
    });

    it("refuses an Unattended repair in either shape", async () => {
      const prior = onDisk("old1234");
      for (const git of [stampingGit({ cwd }).git, wikiRepository().git]) {
        const result = await updated(repair, repaired(prior), { prior, git, authority: "unattended" });
        expect(result).toMatchObject({ ok: false, code: "forbidden" });
        if (!result.ok) expect(result.errors[0]).toContain("An Unattended run never repairs");
      }
    });

    it("refuses a shape it cannot decide: a layout as configuration, a git failure as a retry", async () => {
      const prior = onDisk("old1234");

      // The wiki dir is the code repository's own top level.
      const layout = await updated(repair, repaired(prior), {
        prior,
        cwd: wikiDir,
        git: stampingGit({ cwd: wikiDir }).git,
      });
      expect(layout).toMatchObject({ ok: false, code: "configuration" });
      if (!layout.ok) expect(layout.errors[0]).toContain("own top level");

      const unanswered = await updated(repair, repaired(prior), {
        prior,
        git: stampingGit({ cwd, timeouts: ["isIgnored"] }).git,
      });
      expect(unanswered).toMatchObject({ ok: false, code: "anchor-unavailable" });
      if (!unanswered.ok) expect(unanswered.errors[0]).toContain("Retry");
    });

    it("refuses a missing prior, or a Reference the Page does not hold, before git is asked", async () => {
      // A flat fake cannot even derive the shape: reaching git would refuse
      // these anchor-unavailable instead.
      const flat = createFakeGit({});
      const prior = onDisk("old1234");

      const noPrior = await prepared(repair, repaired(prior), { slug: "login-handling", git: flat });
      expect(noPrior).toMatchObject({ ok: false, code: "invalid" });
      if (!noPrior.ok) expect(noPrior.errors[0]).toContain("No on-disk prior");

      const outOfRange = await updated({ kind: "repair-anchor", refIndex: 2 }, repaired(prior), {
        prior,
        git: flat,
      });
      expect(outOfRange).toEqual({
        ok: false,
        code: "invalid",
        errors: ["This Page has no Reference at index 2 to re-anchor. Nothing was written."],
      });
    });

    it("refuses a Missing-evidence confirmation on an in-repo repair, which stamps nothing", async () => {
      const prior = onDisk("old1234");
      const result = await updated(repair, repaired(prior), {
        prior,
        confirmation: { shas: ["old1234"], readAt: 0 },
      });
      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok) {
        expect(result.errors[0]).toContain("This wiki belongs to the code repository's own history");
      }
    });
  });

  /* ---------------------------------------------------------------------- */

  /**
   * An auto-detected trunk is persisted only by an accepted write, after its
   * Page lands, and never by an Unattended one.
   */
  describe("persisting the detected trunk", () => {
    const policyFile = () => join(wikiDir, "policy.json");

    it("records nothing for a write the gate refuses", async () => {
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({ body: '<Citation symbol="login" />' }),
      );

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("leaves an existing policy byte-identical when I2 refuses the write", async () => {
      const before = '{"freshness":{"lag":12}}';
      await writeFile(policyFile(), before, "utf8");

      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        git: stampingGit({ cwd, unpushed: true }).git,
      });

      expect(result).toMatchObject({ ok: false, code: "off-trunk" });
      expect(await readFile(policyFile(), "utf8")).toBe(before);
    });

    it("adds the detected trunk once the accepted Page lands, keeping other keys", async () => {
      await writeFile(policyFile(), '{"freshness":{"lag":12}}', "utf8");
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.page.policyWrites).toEqual({ trunk: "main" });
      // Preparing writes nothing: the value waits for the Page.
      expect(await readFile(policyFile(), "utf8")).toBe('{"freshness":{"lag":12}}');

      const written = await publish(result.page, { wikiDir, context: "test" });

      expect(await readFile(written.path, "utf8")).toContain("title: Login handling");
      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({
        freshness: { lag: 12 },
        trunk: "main",
      });
    });

    it("records nothing when the Page write itself throws", async () => {
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        slug: "Not A Slug",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      await expect(publish(result.page, { wikiDir, context: "test" })).rejects.toThrow(/Invalid slug/);
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("never records it for an Unattended write, even carrying a person's anchor", async () => {
      const unattended = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        authority: "unattended",
      });
      expect(unattended.ok).toBe(true);
      if (!unattended.ok) return;
      expect(unattended.page.policyWrites).toEqual({});
      await publish(unattended.page, { wikiDir, context: "test" });
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      // An anchor minted for an Unattended run carries nothing to persist,
      // whoever later stamps it.
      const unattendedAnchor = await resolveAnchor({ cwd, wikiDir, git, authority: "unattended" });
      expect(unattendedAnchor.ok && unattendedAnchor.anchor.policyWrites).toEqual({});

      const minted = await resolveAnchor({ cwd, wikiDir, git, authority: "human" });
      expect(minted.ok && minted.anchor.policyWrites).toEqual({ trunk: "main" });
      if (!minted.ok) return;
      const carried = await prepared(
        { kind: "generate", identity: { ...IDENTITY, id: "01CARRIED" } },
        draft({ title: "Session handling" }),
        { anchor: minted.anchor, authority: "unattended" },
      );
      expect(carried.ok && carried.page.policyWrites).toEqual({});
    });

    it("records nothing into a wiki dir the write had to create", async () => {
      const fresh = join(cwd, "new-wiki");
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}), {
        wikiDir: fresh,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.page.policyWrites).toEqual({});

      const written = await publish(result.page, { wikiDir: fresh, context: "test" });

      expect(await readFile(written.path, "utf8")).toContain("title: Login handling");
      await expect(readFile(join(fresh, "policy.json"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("never records a trunk the policy already declares", async () => {
      await writeFile(policyFile(), JSON.stringify({ trunk: "main" }), "utf8");

      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));

      expect(result.ok && result.page.policyWrites).toEqual({});
    });

    it("persists a structural batch's detected trunk once its writes land", async () => {
      const category = (id: string, title: string) => ({
        slug: title.toLowerCase(),
        source: draft({ title }),
        intent: {
          kind: "category-create",
          identity: { id, purpose: STRUCTURAL.purpose },
        } satisfies PublicationIntent,
        prior: null,
      });
      const batch = await prepareStructural(
        [category("01ALPHA", "Alpha"), category("01BETA", "Beta")],
        { cwd, wikiDir, git, authority: "human" },
      );
      expect(batch.ok).toBe(true);
      if (!batch.ok) return;
      expect(batch.pages.map((page) => page.policyWrites)).toEqual([
        { trunk: "main" },
        { trunk: "main" },
      ]);
      // Preparing writes nothing: the value waits for the batch.
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await withStructuralChange({ cwd, wikiDir, git, authority: "human" }, async (pass) => {
        await pass.create({ title: "Alpha", role: "category", purpose: STRUCTURAL.purpose });
        await pass.create({ title: "Beta", role: "category", purpose: STRUCTURAL.purpose });
      });

      expect(JSON.parse(await readFile(policyFile(), "utf8"))).toEqual({ trunk: "main" });
    });

    it("records nothing for a structural batch whose write throws", async () => {
      // Accepted (prepare judges bytes, not the file name) but refused at the
      // write, after the detected trunk would otherwise have been persisted.
      const unwritable = {
        id: STRUCTURAL.id,
        slug: "Not A Slug",
        path: join(wikiDir, "Not A Slug.mdx"),
        data: { title: "Alpha", type: "overview", references: [] },
        body: "Groups.\n",
        source: null,
      };
      await expect(
        withStructuralChange({ cwd, wikiDir, git, authority: "human" }, async (pass) => {
          pass.write(unwritable, { kind: "category-create", identity: STRUCTURAL });
        }),
      ).rejects.toThrow(/Invalid slug/);
      await expect(readFile(policyFile(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("capture and the acceptance gate", () => {
    it("captures hashes for a resolvable citation", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/login.ts"), "export function login() {\n  return 1;\n}\n");

      const source = [
        "---",
        "title: Login handling",
        "type: module",
        "references:",
        "  - kind: symbol",
        "    path: src/login.ts",
        "    symbol: login",
        "---",
        "",
        "# Login handling",
        "",
        'Prose citing <Citation path="src/login.ts" symbol="login" /> the handler.',
        "",
      ].join("\n");

      const result = await prepared({ kind: "generate", identity: IDENTITY }, source);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const [ref] = frontmatterOf(result.page.source).references;
      expect(ref.kind).toBe("symbol");
      if (ref.kind !== "symbol") return;
      expect(ref.body_hash).toEqual(expect.any(String));
      expect(ref.signature_hash).toEqual(expect.any(String));
    });

    it("tolerates a missing frontmatter-only Reference under a lenient intent", async () => {
      const source = [
        "---",
        "title: Login handling",
        "type: module",
        "references:",
        "  - kind: file",
        "    path: src/gone.ts",
        "---",
        "",
        "# Login handling",
        "",
        "Prose about a file that is not there.",
        "",
      ].join("\n");

      const result = await prepared({ kind: "generate", identity: IDENTITY }, source);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(frontmatterOf(result.page.source).references[0].body_hash).toBeUndefined();
    });

    it("refuses that same citation under a strict intent", async () => {
      const source = [
        "---",
        "title: Login handling",
        "type: module",
        "generated_at_sha: old1234",
        "references:",
        "  - kind: file",
        "    path: src/gone.ts",
        "---",
        "",
        "# Login handling",
        "",
        "Prose about a file that is not there.",
        "",
      ].join("\n");

      const result = await updated(
        {
          kind: "refresh",
          generatedBy: { agent_id: "fake", version: "1.0" },
        },
        source,
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("invalid");
      expect(result.errors.join("\n")).toContain("src/gone.ts");
    });

    it("refuses a draft whose components do not render", async () => {
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({ body: '<Citation symbol="login" />' }),
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("invalid");
      expect(result.errors.join("\n")).toMatch(/path/i);
    });

    it("refuses a draft whose frontmatter cannot be parsed at all", async () => {
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        "no frontmatter here",
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors[0]).toContain("unparseable");
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("each intent's authoring rules", () => {
    const wall = "Prose that runs on. ".repeat(40).trim();

    it("holds a generated Page to the structure rule, and a localized refresh not", async () => {
      const generated = await prepared({ kind: "generate", identity: IDENTITY }, draft({ body: wall }));
      expect(generated).toMatchObject({ ok: false, code: "invalid" });
      expect(!generated.ok && generated.errors.join(" ")).toMatch(/split it into 2–4 sentence paragraphs/);

      // A Page that predates the rule is refreshed as it stands.
      const refreshed = await updated(
        { kind: "refresh", generatedBy: { agent_id: "fake", version: "1.0" } },
        draft({ body: wall }),
      );
      expect(refreshed.ok).toBe(true);
    });

    it("holds a regeneration to the title rule, and a reformat not", async () => {
      const source = draft({ title: "How login works" });
      await writeFile(join(wikiDir, "login-handling.mdx"), source, "utf8");
      const regen = await updated({ kind: "regen-in-place", identity: IDENTITY }, source);
      expect(regen).toMatchObject({ ok: false, code: "invalid" });
      expect(!regen.ok && regen.errors[0]).toMatch(/process word/);

      const reformat = await updated({ kind: "reformat", identity: IDENTITY }, source);
      expect(reformat.ok).toBe(true);
    });

    it("stops a generated Page at its first failing rule, and names every one for a Direct author", async () => {
      const source = draft({ title: "How login works", body: `${wall}\n\n## Empty` });
      const generated = await prepared({ kind: "generate", identity: IDENTITY }, source);
      expect(!generated.ok && generated.errors).toEqual([expect.stringMatching(/process word/)]);

      const direct = await prepared({ kind: "direct-create", id: "01DIRECT", parent: null }, source);
      expect(!direct.ok && direct.errors).toEqual([
        expect.stringMatching(/process word/),
        expect.stringMatching(/has no content/),
        expect.stringMatching(/ends with the heading/),
        expect.stringMatching(/split it into 2–4 sentence paragraphs/),
      ]);
    });

    it("refuses a CrossLink nothing resolves, unless it names a Page landing beside this one", async () => {
      const source = draft({ body: 'See <CrossLink page="Session storage" /> for the rest.' });
      const alone = await prepared({ kind: "generate", identity: IDENTITY }, source);
      expect(!alone.ok && alone.errors).toEqual([
        'CrossLink target "Session storage" does not resolve to an existing or approved Page.',
      ]);

      const beside = await prepared({ kind: "generate", identity: IDENTITY }, source, {
        knownPageTitles: ["Session storage"],
      });
      expect(beside.ok).toBe(true);
    });

    it("refuses a backticked Citation of a real file", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/login.ts"), "export function login() {}\n");
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({ body: 'Login starts at `<Citation path="src/login.ts" symbol="login" />`.' }),
      );
      expect(!result.ok && result.errors[0]).toMatch(/Remove the backticks to cite src\/login\.ts/);
    });

    it("leaves a draft's CrossLinks to prepare when it has no map yet", async () => {
      const body = 'See <CrossLink page="Session storage" />.\n';
      await expect(
        checkDraftAcceptance("direct-update", body, { cwd, title: "Login handling" }),
      ).resolves.toEqual([]);
      await expect(
        checkDraftAcceptance("direct-create", body, {
          cwd,
          title: "Login handling",
          map: { version: 5, pages: [], byFile: {}, bySymbol: {} } as unknown as RoutingMap,
        }),
      ).resolves.toEqual([
        'CrossLink target "Session storage" does not resolve to an existing or approved Page.',
      ]);
    });
  });

  describe("State charts", () => {
    beforeEach(async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/auth.ts"), "export function login() {}\nexport function logout() {}\n");
    });

    const map = { version: 5, pages: [], byFile: {}, bySymbol: {} } as unknown as RoutingMap;
    const CITED =
      '## Signing in\n\nSigning in starts at <Citation path="src/auth.ts" symbol="login" /> and a session ends at <Citation path="src/auth.ts" symbol="logout" />.\n';
    const ONE_LINE_MODEL = VALID_MODEL.replace(/\n\s*/g, " ");
    const kinds = Object.keys(PUBLICATION_POLICY) as PublicationIntentKind[];

    /**
     * What each write path may do to a Page's charts. Every intent is named,
     * so a new one does not compile until it has decided, and the gate cases
     * below then run for it: a write path cannot exist that skips the gate.
     */
    const RULE: Record<PublicationIntentKind, AcceptanceRules["stateCharts"]> = {
      generate: "authored",
      "regen-in-place": "authored",
      reformat: "authored",
      "direct-create": "authored",
      "direct-update": "authored",
      refresh: "authored",
      revalidate: "carried",
      "repair-anchor": "carried",
      "link-rebind": "carried",
      "area-jurisdiction": "carried",
      "category-create": "carried",
      "structural-move": "carried",
    };
    const authored = kinds.filter((kind) => RULE[kind] === "authored");
    const carried = kinds.filter((kind) => RULE[kind] === "carried");

    const refused = async (
      kind: PublicationIntentKind,
      source: string,
      prior: string | null,
      removedStateCharts?: string[],
    ) => {
      const result = await checkAcceptance(kind, source, { cwd, map, prior, removedStateCharts });
      return result.ok ? [] : result.errors;
    };

    it("decides for every row of the policy table", () => {
      expect(Object.keys(RULE).sort()).toEqual([...kinds].sort());
      for (const kind of kinds) expect(PUBLICATION_POLICY[kind].accept.stateCharts).toBe(RULE[kind]);
    });

    /** The four charts no write path may put on disk, each with what the gate says of it. */
    const ILLEGAL: [string, string, string][] = [
      ["an executable expression", withModel('"Visitor"', 'String("Visitor")'), "not static data"],
      ["an unknown component version", withModel("version: 1", "version: 2"), "reads State chart version 1"],
      [
        "a transition to a state that does not exist",
        withModel('to: "signed-in"', 'to: "dashboard"'),
        'no state has the id "dashboard"',
      ],
      [
        "an evidence key with no Citation",
        withModel('evidenceKeys: ["src/auth.ts#login"]', 'evidenceKeys: ["src/auth.ts#register"]'),
        '"src/auth.ts#register" is not the key of a visible <Citation>',
      ],
    ];
    const gateCases = kinds.flatMap((kind) => ILLEGAL.map((illegal) => [kind, ...illegal] as const));

    it.each(gateCases)("%s refuses %s on a Page it creates", async (kind, _what, body, said) => {
      const errors = await refused(kind, stateChartPage(body), null);
      expect(errors.join("\n")).toContain(said);
    });

    it.each(gateCases)("%s refuses %s over a Page that held a valid chart", async (kind, _what, body, said) => {
      const errors = await refused(kind, stateChartPage(body), stateChartPage());
      expect(errors.join("\n")).toContain(said);
    });

    it.each(gateCases)("%s refuses %s even where the Page on disk already held it", async (kind, _what, body, said) => {
      const errors = await refused(kind, stateChartPage(body), stateChartPage(body));
      expect(errors.join("\n")).toContain(said);
    });

    it("runs the gate for a write that is not gated, on a Page that does not render for another reason", async () => {
      // A component outside the vocabulary makes the Page Malformed; the chart is still judged.
      const broken = (body: string) => stateChartPage(`${body}\n<Marquee />\n`);
      for (const kind of ["repair-anchor", "structural-move"] as const) {
        expect(PUBLICATION_POLICY[kind].gate).toBe(false);
        expect(await refused(kind, broken(stateChartBody()), broken(stateChartBody()))).toEqual([]);
        const errors = await refused(kind, broken(ILLEGAL[2][1]), broken(stateChartBody()));
        expect(errors.join("\n")).toContain(ILLEGAL[2][2]);
      }
    });

    describe("a write that authors the body", () => {
      it.each(authored)("%s may add a valid chart to a Page it creates", async (kind) => {
        expect(await refused(kind, stateChartPage(), null)).toEqual([]);
      });

      it.each(authored)("%s may add a valid chart to a Page that held none", async (kind) => {
        expect(await refused(kind, stateChartPage(), stateChartPage(CITED))).toEqual([]);
      });

      it.each(authored)("%s may change a chart the Page holds, under its chart id", async (kind) => {
        const prior = stateChartPage(withModel('actor: "Visitor"', 'actor: "Member"'));
        expect(await refused(kind, stateChartPage(), prior)).toEqual([]);
      });

      it.each(authored)("%s refuses a body that leaves out a chart the Page holds", async (kind) => {
        const errors = await refused(kind, stateChartPage(CITED), stateChartPage());
        expect(errors).toEqual([expect.stringContaining('This Page owns the State chart "sign-in"')]);
      });

      it.each(authored)("%s refuses a body that renames a chart: the old id is gone", async (kind) => {
        const renamed = stateChartPage(withModel('id: "sign-in"', 'id: "log-in"'));
        const errors = await refused(kind, renamed, stateChartPage());
        expect(errors).toEqual([expect.stringContaining('This Page owns the State chart "sign-in"')]);
      });

      it.each(authored)("%s removes a chart the write names as removed", async (kind) => {
        expect(await refused(kind, stateChartPage(CITED), stateChartPage(), ["sign-in"])).toEqual([]);
      });

      it("keeps nothing of a Page on disk whose chart the gate refuses: it renders none", async () => {
        const prior = stateChartPage(ILLEGAL[2][1]);
        expect(await refused("regen-in-place", stateChartPage(CITED), prior)).toEqual([]);
      });
    });

    describe("a write that carries the body", () => {
      const ADDS = expect.stringContaining("may not add or change a State chart");
      const DROPS = expect.stringContaining('would drop or change the State chart "sign-in"');

      it.each(carried)("%s keeps a chart the Page holds while the body around it moves", async (kind) => {
        // The body moved, as a rebound link moves it, and the chart did not.
        const source = stateChartPage(`${stateChartBody()}\nA sentence the write added.\n`);
        expect(await refused(kind, source, stateChartPage())).toEqual([]);
      });

      it.each(carried)("%s refuses a chart on a Page it creates", async (kind) => {
        expect(await refused(kind, stateChartPage(), null)).toContainEqual(ADDS);
      });

      it.each(carried)("%s refuses a chart the Page on disk does not hold", async (kind) => {
        expect(await refused(kind, stateChartPage(), stateChartPage(CITED))).toContainEqual(ADDS);
      });

      it.each(carried)("%s refuses another model under the chart id the Page holds", async (kind) => {
        const prior = stateChartPage(withModel('actor: "Visitor"', 'actor: "Member"'));
        const errors = await refused(kind, stateChartPage(), prior);
        expect(errors).toContainEqual(ADDS);
        expect(errors).toContainEqual(DROPS);
      });

      it.each(carried)("%s refuses to drop a chart the Page holds", async (kind) => {
        expect(await refused(kind, stateChartPage(CITED), stateChartPage())).toContainEqual(DROPS);
      });

      it.each(carried)("%s does not take a removal: only a write that authors the body removes a chart", async (kind) => {
        expect(await refused(kind, stateChartPage(CITED), stateChartPage(), ["sign-in"])).toContainEqual(DROPS);
      });

      // Text can hide a tag from a scan: a pair of backticks inside attribute
      // strings masks everything between them. The tree does not.
      const HIDDEN = stateChartPage(
        `${CITED}\n<Note type="info" title="a \` b">\n<StateChart model={${ONE_LINE_MODEL}} />\n<Tabs>\n<Tab id="t" label="c \` d">x</Tab>\n</Tabs>\n</Note>\n`,
      );

      it.each(carried)("%s refuses a chart a scan of the text cannot see", async (kind) => {
        expect(await refused(kind, HIDDEN, null)).toContainEqual(ADDS);
      });

      it("refuses a link rebind that turns a dangling CrossLink's text into a chart", async () => {
        // No chart element before: the tag is the text of a `page` attribute.
        const model = ONE_LINE_MODEL.replaceAll("->", "to").replaceAll('"', "'");
        const before = stateChartPage(`${CITED}\n<CrossLink page="<StateChart model={${model}} /" />>\n`);
        await expect(checkPageRenderability(before)).resolves.toMatchObject({ ok: true, stateCharts: [] });

        const unwrapped = unwrapUnresolvedTitleOnlyCrossLinks(before, map);
        expect(unwrapped.removed).toBe(1);
        await expect(checkPageRenderability(unwrapped.body)).resolves.toMatchObject({
          ok: true,
          stateCharts: [{ id: "sign-in" }],
        });

        expect(await refused("link-rebind", unwrapped.body, before)).toContainEqual(ADDS);
      });
    });

    describe("at prepare", () => {
      beforeEach(async () => {
        await mkdir(join(cwd, "src"), { recursive: true });
        await writeFile(join(cwd, "src/auth.ts"), "export function login() {}\nexport function logout() {}\n");
      });

      const chartDraft = (body: string) =>
        draft({ title: "Sign-in", body: `What a visitor sees while signing in.\n\n${body}` });
      const intents = [
        { kind: "generate", identity: IDENTITY },
        { kind: "direct-create", id: IDENTITY.id, parent: null },
      ] satisfies PublicationIntent[];

      it("accepts a valid chart from an Agent and from a Direct author", async () => {
        for (const intent of intents) {
          const result = await prepared(intent, chartDraft(stateChartBody()));
          expect(result.ok ? [] : result).toEqual([]);
        }
      });

      it.each(ILLEGAL)("refuses %s and prepares nothing", async (_what, body, said) => {
        for (const intent of intents) {
          const result = await prepared(intent, chartDraft(body));
          expect(result).toMatchObject({ ok: false, code: "invalid" });
          expect(!result.ok && result.errors.join("\n")).toContain(said);
        }
      });

      it("refuses a regeneration that leaves out the chart the Page on disk holds", async () => {
        const onDisk = chartDraft(stateChartBody());
        await writeFile(join(wikiDir, "login-handling.mdx"), onDisk, "utf8");

        const dropped = await prepared({ kind: "regen-in-place", identity: IDENTITY }, chartDraft(CITED), {
          slug: "login-handling",
          prior: onDisk,
        });
        expect(dropped).toMatchObject({ ok: false, code: "invalid" });
        expect(!dropped.ok && dropped.errors[0]).toContain('This Page owns the State chart "sign-in"');

        const removed = await prepared({ kind: "regen-in-place", identity: IDENTITY }, chartDraft(CITED), {
          slug: "login-handling",
          prior: onDisk,
          removedStateCharts: ["sign-in"],
        });
        expect(removed.ok).toBe(true);
      });
    });
  });

  describe("the wiki transaction", () => {
    const create = async (title: string, id = `01${title.toUpperCase().replace(/\W/g, "")}`) => {
      const result = await prepared({ kind: "generate", identity: { ...IDENTITY, id } }, draft({ title }));
      if (!result.ok) throw new Error(result.errors.join("; "));
      return result.page;
    };
    const pageFiles = async () => (await readdir(wikiDir)).filter((name) => name.endsWith(".mdx")).sort();
    /** A rebuild that cannot write: `index.json` is a directory. */
    const breakTheMap = () => mkdir(join(wikiDir, "index.json"), { recursive: true });

    it("lands a flush without rebuilding, and rebuilds once on commit", async () => {
      const transaction = openWikiTransaction(wikiDir, { context: "test" });
      transaction.write(await create("Alpha"));
      const flushed = await transaction.flush();
      expect(flushed.written.map((page) => page.slug)).toEqual(["alpha"]);
      await expect(readFile(join(wikiDir, "index.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      transaction.write(await create("Beta"));
      const { written, map } = await transaction.commit();
      expect(written.map((page) => page.slug)).toEqual(["beta"]);
      expect(map?.pages.map((entry) => entry.slug)).toEqual(["alpha", "beta"]);
      expect(await pageFiles()).toEqual(["alpha.mdx", "beta.mdx"]);
      expect(() => transaction.write({} as PreparedPage)).toThrow(/already committed/);
    });

    it("lets one of two concurrent claims of a title win the slug, and suffixes the other", async () => {
      const [first, second] = await Promise.all([
        publish(await create("Alpha", "01FIRST"), { wikiDir, context: "test" }),
        publish(await create("Alpha", "01SECOND"), { wikiDir, context: "test" }),
      ]);
      expect([first.slug, second.slug].sort()).toEqual(["alpha", "alpha-2"]);
      // No staging file is left behind.
      expect((await readdir(wikiDir)).filter((name) => name.includes(".mdx")).sort()).toEqual([
        "alpha-2.mdx",
        "alpha.mdx",
      ]);
    });

    it("reports which removals found a Page, and refuses a slug that is not one before touching disk", async () => {
      await publish(await create("Alpha"), { wikiDir, context: "test" });
      const outside = join(cwd, "outside.mdx");
      await writeFile(outside, "not a page", "utf8");

      const transaction = openWikiTransaction(wikiDir, { context: "test" });
      expect(() => transaction.delete("../outside")).toThrow(/Invalid slug/);
      expect(() => transaction.delete("drift")).toThrow(/Invalid slug/);
      transaction.delete("alpha");
      transaction.delete("never-existed");
      const { removed, map } = await transaction.commit();

      expect(removed).toEqual([true, false]);
      expect(map?.pages).toEqual([]);
      expect(await readFile(outside, "utf8")).toBe("not a page");
    });

    it("reports a failed rebuild after a content write, and fails a commit that removed a Page", async () => {
      const warn = vi.spyOn(console, "error").mockImplementation(() => {});
      const page = await create("Alpha");
      await breakTheMap();
      const failures: string[] = [];
      const content = await publish(page, {
        wikiDir,
        context: "test",
        onRebuildFailure: (message) => failures.push(message),
      });
      expect(content.slug).toBe("alpha");
      expect(failures).toHaveLength(1);

      const removal = openWikiTransaction(wikiDir, { context: "test" });
      removal.delete("alpha");
      await expect(removal.commit()).rejects.toThrow();
      expect(await pageFiles()).toEqual([]);
      warn.mockRestore();
    });
  });

  describe("acceptance cannot be forged", () => {
    it("refuses a copy of a prepared Page carrying different bytes", async () => {
      // The type brand survives an object spread, so the copy below typechecks
      // with no cast. Only the runtime registry stops it from reaching disk.
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const forged = { ...result.page, source: draft({ body: "Hand-stamped." }) };

      await expect(
        publish(forged, { wikiDir, context: "forgery test" }),
      ).rejects.toThrow(/did not come from Publication/);
      await expect(readFile(join(wikiDir, "login-handling.mdx"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  });

  describe("the content write", () => {
    it("claims a free slug from the title and rebuilds the routing map", async () => {
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const written = await publish(result.page, { wikiDir, context: "test" });

      expect(written.slug).toBe("login-handling");
      expect(await readFile(written.path, "utf8")).toContain("title: Login handling");
      const map = JSON.parse(await readFile(join(wikiDir, "index.json"), "utf8"));
      expect(map.pages).toHaveLength(1);
    });

    it("suffixes a slug already taken by another Page", async () => {
      const first = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!first.ok) throw new Error("fixture");
      await publish(first.page, { wikiDir, context: "test" });

      const second = await prepared(
        { kind: "generate", identity: { ...IDENTITY, id: "01SECOND" } },
        draft({}),
      );
      if (!second.ok) throw new Error("fixture");
      const written = await publish(second.page, { wikiDir, context: "test" });

      expect(written.slug).toBe("login-handling-2");
    });

    it("overwrites in place when the intent carries a slug", async () => {
      const first = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!first.ok) throw new Error("fixture");
      await publish(first.page, { wikiDir, context: "test" });

      const again = await prepared(
        { kind: "regen-in-place", identity: IDENTITY },
        draft({ body: "Replacement prose for the very same Page." }),
        { slug: "login-handling", prior: await readFile(join(wikiDir, "login-handling.mdx"), "utf8") },
      );
      if (!again.ok) throw new Error("fixture");
      const written = await publish(again.page, { wikiDir, context: "test" });

      expect(written.slug).toBe("login-handling");
      expect(await readFile(written.path, "utf8")).toContain("Replacement prose");
      const map = JSON.parse(await readFile(join(wikiDir, "index.json"), "utf8"));
      expect(map.pages).toHaveLength(1);
    });

    it("waits out a writer holding the lock past a plain write's wait, never writing unlocked", async () => {
      // The write re-reads its prior and claims its slug under the lock, and
      // decides from those reads whether to write at all: taken unlocked, the
      // check and the write race the writer still holding it.
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!result.ok) throw new Error("fixture");
      const release = await holdWikiLock(wikiDir);
      let settled = false;
      const publishing = publish(result.page, { wikiDir, context: "test" }).finally(() => {
        settled = true;
      });
      await pastPlainWriteWait();
      expect(settled).toBe(false);
      await expect(readFile(join(wikiDir, "login-handling.mdx"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      await release();
      expect((await publishing).slug).toBe("login-handling");
    });

    it("keeps the wiki dir's git hygiene on every write, without dropping user lines", async () => {
      const first = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!first.ok) throw new Error("fixture");
      await publish(first.page, { wikiDir, context: "test" });

      const ignore = await readFile(join(wikiDir, ".gitignore"), "utf8");
      expect(ignore).toContain("\n/.cache/\n/.locks/\n*.tmp\n");
      expect(ignore).not.toMatch(/survey|clusters/);
      expect(await readFile(join(wikiDir, ".gitattributes"), "utf8")).toContain(
        "\n*.mdx text eol=lf\n*.json text eol=lf\n/index.json linguist-generated\n",
      );

      await writeFile(join(wikiDir, ".gitignore"), `${ignore}drafts/\n`, "utf8");
      const again = await prepared(
        { kind: "regen-in-place", identity: IDENTITY },
        draft({ body: "Replacement prose for the very same Page." }),
        { slug: "login-handling", prior: await readFile(join(wikiDir, "login-handling.mdx"), "utf8") },
      );
      if (!again.ok) throw new Error("fixture");
      await publish(again.page, { wikiDir, context: "test" });
      expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toBe(`${ignore}drafts/\n`);
    });
  });

  /* ---------------------------------------------------------------------- */

  /**
   * Monotone capture (I6) and the prior it reads: a stamping write
   * is judged against the Page as it stands on disk, by a caller allowed to
   * take it, and lands only while those bytes still stand.
   */
  describe("Monotone capture over the Page on disk (I6)", () => {
    const sha = (label: string) =>
      createHash("sha1").update(`publication-i6 ${label}`).digest("hex");
    const c1 = sha("c1");
    const c2 = sha("c2");
    const stranger = sha("never fetched");

    /** c1 ─ c2: origin/main = c2, main = HEAD = c1, so the checkout is one behind. */
    const behind = (workTree: { ignored?: string[] } = {}) =>
      createFakeGit({
        graph: {
          commits: [{ sha: c1 }, { sha: c2, parents: [c1] }],
          refs: { "refs/heads/main": c1, "refs/remotes/origin/main": c2 },
          head: c1,
          gitVersion: "2.45.0",
          workTree: { toplevel: realpathSync.native(cwd), ...workTree },
        },
      });

    /** A stored Page whose one Reference records `located` as its Location commit. */
    const onDisk = (stamps: { generated: string; located?: string }) =>
      [
        "---",
        `id: ${IDENTITY.id}`,
        "title: Login handling",
        "type: module",
        `generated_at_sha: ${stamps.generated}`,
        "references:",
        "  - kind: file",
        "    path: src/login.ts",
        ...(stamps.located ? [`    located_at: ${stamps.located}`] : []),
        "---",
        "",
        "# Login handling",
        "",
        "Prose that is long enough to read as a real page.",
        "",
      ].join("\n");

    const UPDATES: PublicationIntent[] = [
      { kind: "direct-update", id: IDENTITY.id },
      { kind: "regen-in-place", identity: IDENTITY },
      { kind: "refresh", generatedBy: { agent_id: "fake", version: "1.0" } },
      { kind: "revalidate", authority: "human" },
      { kind: "area-jurisdiction" },
    ];

    it("refuses every stamping update over evidence newer than the stamp, whatever the candidate holds", async () => {
      // The candidate rebuilt its References and holds no Location commit at
      // all; the Page on disk records c2, which this checkout is behind.
      const candidate = draft({ extra: { id: IDENTITY.id } });
      const prior = onDisk({ generated: c1.slice(0, 12), located: c2 });
      for (const intent of UPDATES) {
        _resetPlacementMemoForTests();
        const result = await prepared(intent, candidate, {
          slug: "login-handling",
          prior,
          git: behind(),
        });
        expect(result, intent.kind).toEqual({
          ok: false,
          code: "checkout-behind",
          errors: [expect.stringContaining("Monotone capture")],
          refusal: {
            code: "checkout-behind",
            remedy: "pull",
            values: [c2],
            readAt: null,
            message: expect.stringContaining("Nothing was written."),
          },
        });
        if (!result.ok) expect(result.errors).toEqual([result.refusal!.message]);
      }
    });

    it("never judges by the candidate: newer evidence only it names is no refusal", async () => {
      const result = await prepared(
        { kind: "direct-update", id: IDENTITY.id },
        onDisk({ generated: c1.slice(0, 12), located: c2 }),
        { slug: "login-handling", prior: onDisk({ generated: c1.slice(0, 12) }), git: behind() },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // Recaptured, so the candidate's Location commit is not carried either.
      const [ref] = rawOf(result.page.source).references as Array<Record<string, unknown>>;
      expect(ref).not.toHaveProperty("located_at");
    });

    it("refuses evidence a wiki repository's clone lacks, with the read time on a 2 s boundary", async () => {
      const result = await prepared(
        { kind: "direct-update", id: IDENTITY.id },
        draft({ extra: { id: IDENTITY.id } }),
        {
          slug: "login-handling",
          prior: onDisk({ generated: c1.slice(0, 12), located: stranger }),
          git: behind({ ignored: [".codewiki/"] }),
          now: () => new Date(1_790_000_001_500),
        },
      );
      expect(result).toMatchObject({
        ok: false,
        code: "evidence-missing",
        refusal: {
          code: "evidence-missing",
          remedy: "fetch-then-confirm",
          values: [stranger],
          readAt: 1_790_000_000_000,
        },
      });
    });

    it("judges bytes on disk with no frontmatter block by the stamps they still name, not as a create", async () => {
      // A reformat gives such a Page frontmatter again, so I6 never strands
      // it; a stamp the fence-less bytes still name is judged as any other.
      const fenceless = onDisk({ generated: c1.slice(0, 12), located: c2 }).replace(/^---\n/, "");
      const refused = await prepared(
        { kind: "direct-update", id: IDENTITY.id },
        draft({ extra: { id: IDENTITY.id } }),
        { slug: "login-handling", prior: fenceless, git: behind() },
      );
      expect(refused).toMatchObject({ ok: false, code: "checkout-behind", refusal: { values: [c2] } });

      _resetPlacementMemoForTests();
      const prose = await prepared(
        { kind: "direct-update", id: IDENTITY.id },
        draft({ extra: { id: IDENTITY.id } }),
        { slug: "login-handling", prior: "# Someone replaced the whole Page\n", git: behind() },
      );
      expect(prose.ok).toBe(true);
    });

    it("refuses an update with no prior before asking git anything", async () => {
      // A flat fake cannot stamp at all: reaching the anchor would refuse it
      // anchor-unavailable instead.
      for (const intent of UPDATES) {
        const result = await prepared(intent, draft({ extra: { id: IDENTITY.id } }), {
          slug: "login-handling",
          prior: null,
          git: createFakeGit({}),
        });
        expect(result, intent.kind).toMatchObject({ ok: false, code: "invalid" });
        if (!result.ok) expect(result.errors[0]).toContain("No on-disk prior");
      }
      // Bytes read from a Page the write cannot name would never be re-checked.
      const unnamed = await prepared(
        { kind: "direct-update", id: IDENTITY.id },
        draft({ extra: { id: IDENTITY.id } }),
        { prior: draft({}), git: createFakeGit({}) },
      );
      expect(unnamed).toMatchObject({ ok: false, code: "invalid" });
    });

    it("lets a create proceed with no prior", async () => {
      const creates: PublicationIntent[] = [
        { kind: "generate", identity: IDENTITY },
        { kind: "direct-create", id: IDENTITY.id, parent: null },
        { kind: "category-create", identity: STRUCTURAL },
        { kind: "area-jurisdiction", identity: STRUCTURAL },
      ];
      for (const intent of creates) {
        const result = await prepared(intent, draft({}));
        expect(result.ok, intent.kind).toBe(true);
      }
    });

    it("drops Location commits on a recapture and carries them otherwise", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/login.ts"), "export const login = 1;\n");
      // HEAD's own commit: on the line, so I6 lets every update through.
      const page = onDisk({ generated: "old1234", located: head });
      const located = (source: string) =>
        (rawOf(source).references as Array<Record<string, unknown>>)[0].located_at;

      const recaptures: PublicationIntent[] = [
        { kind: "generate", identity: IDENTITY },
        { kind: "direct-create", id: IDENTITY.id, parent: null },
        ...UPDATES,
      ];
      for (const intent of recaptures) {
        const creates = intent.kind === "generate" || intent.kind === "direct-create";
        const result = await prepared(
          intent,
          page,
          creates ? {} : { slug: "login-handling", prior: page },
        );
        expect(result.ok, intent.kind).toBe(true);
        if (result.ok) expect(located(result.page.source), intent.kind).toBeUndefined();
      }

      const carries: PublicationIntent[] = [
        { kind: "link-rebind" },
        { kind: "structural-move" },
        // In-repo: a repair stamps no Location commit and keeps the one it has.
        { kind: "repair-anchor", refIndex: 0 },
      ];
      for (const intent of carries) {
        const result = await prepared(intent, page, { slug: "login-handling", prior: page });
        expect(result.ok, intent.kind).toBe(true);
        if (result.ok) expect(located(result.page.source), intent.kind).toBe(head);
      }
    });

    describe("an Unattended caller", () => {
      it("never rewrites an existing Page, and is refused before git is asked", async () => {
        const rewrites: PublicationIntent[] = [
          { kind: "direct-update", id: IDENTITY.id },
          { kind: "regen-in-place", identity: IDENTITY },
          { kind: "area-jurisdiction" },
          // A Category pass reusing a matched Category in place: a create by
          // intent, over a Page on disk.
          { kind: "category-create", identity: STRUCTURAL },
          { kind: "revalidate", authority: "direct" },
        ];
        const existing = draft({ extra: { id: IDENTITY.id, generated_at_sha: "old1234" } });
        for (const intent of rewrites) {
          const result = await prepared(intent, existing, {
            slug: "login-handling",
            prior: existing,
            authority: "unattended",
            git: createFakeGit({}),
          });
          expect(result, intent.kind).toMatchObject({ ok: false, code: "forbidden" });
          if (!result.ok) expect(result.errors[0]).toContain("Unattended");
        }
        // The same writes by a person are judged, not forbidden.
        for (const intent of rewrites) {
          const result = await prepared(intent, existing, { slug: "login-handling", prior: existing });
          expect(result.ok, intent.kind).toBe(true);
        }
      });

      it("may create, and may refresh, persisting nothing to policy", async () => {
        const clean = stampingGit({ cwd, dirtyFiles: [], files: [] }).git;
        const created = await prepared(
          { kind: "area-jurisdiction", identity: STRUCTURAL },
          draft({}),
          { authority: "unattended", git: clean },
        );
        expect(created.ok).toBe(true);
        if (created.ok) expect(created.page.policyWrites).toEqual({});

        const category = await prepared(
          { kind: "category-create", identity: STRUCTURAL },
          draft({}),
          { authority: "unattended", git: clean },
        );
        expect(category.ok).toBe(true);
        if (category.ok) expect(category.page.policyWrites).toEqual({});

        const refreshed = await prepared(
          { kind: "refresh", generatedBy: { agent_id: "fake", version: "1.0" } },
          draft({ extra: { id: IDENTITY.id, generated_at_sha: "old1234" } }),
          {
            slug: "login-handling",
            prior: draft({ extra: { id: IDENTITY.id } }),
            authority: "unattended",
            git: clean,
          },
        );
        expect(refreshed.ok).toBe(true);
      });

      it("refuses a stamp over cited paths that are not committed and clean, naming them", async () => {
        await mkdir(join(cwd, "src"), { recursive: true });
        await writeFile(join(cwd, "src/login.ts"), "export const login = 1;\n");
        await writeFile(join(cwd, "src/session.ts"), "export const session = 1;\n");
        const citing = [
          "---",
          "title: Login handling",
          "type: module",
          "references:",
          "  - kind: file",
          "    path: src/login.ts",
          "capabilities:",
          "  - path: src/session.ts",
          "    symbol: session",
          "    purpose: hold the signed-in session",
          "    status: exported",
          "---",
          "",
          "# Login handling",
          "",
          "Prose that is long enough to read as a real page.",
          "",
        ].join("\n");
        const intent: PublicationIntent = { kind: "generate", identity: IDENTITY };
        const both = ["src/login.ts", "src/session.ts"];
        const cases = [
          {
            port: stampingGit({ cwd, dirtyFiles: ["src/login.ts"], files: both }).git,
            paths: ["src/login.ts"],
            why: "src/login.ts has uncommitted changes",
          },
          {
            port: stampingGit({ cwd, dirtyFiles: [], files: ["src/login.ts"] }).git,
            paths: ["src/session.ts"],
            why: "src/session.ts is not committed at all",
          },
          {
            // A git that cannot list either view vouches for nothing.
            port: stampingGit({ cwd }).git,
            paths: both,
            why: "Git could not list uncommitted or untracked files",
          },
        ];
        for (const { port, paths, why } of cases) {
          const result = await prepared(intent, citing, { authority: "unattended", git: port });
          expect(result, why).toMatchObject({ ok: false, code: "unclean-source", paths });
          if (!result.ok) {
            expect(result.errors[0]).toContain(why);
            expect(result.errors[0]).toContain("Unattended");
          }
          // A person may stamp their own uncommitted edit.
          const human = await prepared(intent, citing, { authority: "human", git: port });
          expect(human.ok, why).toBe(true);
        }

        const committed = stampingGit({ cwd, dirtyFiles: [], files: both }).git;
        const accepted = await prepared(intent, citing, { authority: "unattended", git: committed });
        expect(accepted.ok).toBe(true);
        if (accepted.ok) expect(accepted.page.policyWrites).toEqual({});
      });
    });

    describe("publish", () => {
      /** A published Page, and a regeneration prepared against its bytes. */
      const publishedThenPrepared = async () => {
        const first = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
        if (!first.ok) throw new Error("fixture");
        await publish(first.page, { wikiDir, context: "test" });
        const path = join(wikiDir, "login-handling.mdx");
        const again = await prepared(
          { kind: "regen-in-place", identity: IDENTITY },
          draft({ body: "Replacement prose for the very same Page." }),
          { slug: "login-handling", prior: await readFile(path, "utf8") },
        );
        if (!again.ok) throw new Error("fixture");
        return { path, again: again.page };
      };

      it("writes nothing over a Page that changed after the write read it", async () => {
        const { path, again } = await publishedThenPrepared();
        const concurrent = draft({ body: "Someone else's newer prose." });
        await writeFile(path, concurrent, "utf8");
        const map = await readFile(join(wikiDir, "index.json"), "utf8");

        const refused = publish(again, { wikiDir, context: "test" });
        await expect(refused).rejects.toBeInstanceOf(PageRevisionConflict);
        await expect(refused).rejects.toThrow(/changed on disk after this write read it/);
        expect(await readFile(path, "utf8")).toBe(concurrent);
        expect(await readFile(join(wikiDir, "index.json"), "utf8")).toBe(map);
      });

      it("writes nothing over a Page deleted after the write read it", async () => {
        const { path, again } = await publishedThenPrepared();
        await rm(path);

        await expect(publish(again, { wikiDir, context: "test" })).rejects.toBeInstanceOf(
          PageRevisionConflict,
        );
        await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      });

      it("writes over the very bytes it read", async () => {
        const { path, again } = await publishedThenPrepared();
        await publish(again, { wikiDir, context: "test" });
        expect(await readFile(path, "utf8")).toContain("Replacement prose");
      });

      it("never lets a create at a named slug replace a file standing there", async () => {
        // A Category or an Area names the slug it creates. A file there,
        // parseable or not, is a Page nobody judged, so the create refuses
        // rather than overwrite it, and persists no detected policy.
        const create = await prepared(
          { kind: "category-create", identity: STRUCTURAL },
          draft({}),
          { slug: "login-handling" },
        );
        if (!create.ok) throw new Error("fixture");
        expect(create.page.policyWrites).not.toEqual({});
        const path = join(wikiDir, "login-handling.mdx");
        const standing = "---\ntitle: Login handling\ntype: not-a-type\n---\n\nA human's Page.\n";
        await writeFile(path, standing, "utf8");

        const refused = publish(create.page, { wikiDir, context: "test" });
        await expect(refused).rejects.toBeInstanceOf(PageRevisionConflict);
        await expect(refused).rejects.toThrow(/A Page already stands at "login-handling"/);
        expect(await readFile(path, "utf8")).toBe(standing);
        await expect(readFile(join(wikiDir, "policy.json"), "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
    });
  });
});
