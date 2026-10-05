import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit, TRUNK_REMOTE_ENV, type GitPort } from "@/lib/git";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  prepare,
  preparedAttestation,
  publish,
  resolveAnchor,
  PUBLICATION_POLICY,
  type PageIdentity,
  type PublicationIntent,
  type PublicationIntentKind,
} from "./publication";

const IDENTITY: PageIdentity = {
  id: "01TESTTESTTESTTESTTESTTEST",
  provenance: "outline",
  parent: null,
  role: null,
  generatedBy: { agent_id: "fake", version: "1.0" },
};

const draft = (input: {
  title?: string;
  type?: string;
  body?: string;
  extra?: Record<string, string>;
}) =>
  [
    "---",
    `title: ${input.title ?? "Login flow"}`,
    `type: ${input.type ?? "module"}`,
    ...Object.entries(input.extra ?? {}).map(([k, v]) => `${k}: ${v}`),
    "references: []",
    "---",
    "",
    `# ${input.title ?? "Login flow"}`,
    "",
    input.body ?? "Prose that is long enough to read as a real page.",
    "",
  ].join("\n");

describe("Publication", () => {
  let cwd: string;
  let wikiDir: string;
  let git: GitPort;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "codewiki-publication-"));
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    git = createFakeGit({ headSha: "abc1234" });
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  const prepared = async (
    intent: PublicationIntent,
    source: string,
    overrides: Partial<Parameters<typeof prepare>[0]> = {},
  ) => prepare({ intent, source, cwd, wikiDir, git, ...overrides });

  const frontmatterOf = (source: string) => splitPage(source)!.frontmatter;
  const rawOf = (source: string) => splitPage(source)!.data;

  /* ---------------------------------------------------------------------- */

  describe("the write-intent truth table (ADR-0047)", () => {
    // The table *is* the specification. Asserting it literally means a policy
    // drift fails here rather than shipping a Page with the wrong evidence.
    const EXPECTED: Record<
      PublicationIntentKind,
      [
        capturesAnchor: boolean,
        capture: string,
        verified: string,
        gate: boolean,
        rebuild: string,
      ]
    > = {
      generate: [true, "lenient", "clear", true, "best-effort"],
      "regen-in-place": [true, "lenient", "clear", true, "best-effort"],
      "direct-create": [true, "lenient", "clear", true, "best-effort"],
      "direct-update": [true, "lenient", "clear", true, "best-effort"],
      refresh: [true, "strict", "clear", true, "best-effort"],
      revalidate: [true, "strict", "stamp", true, "best-effort"],
      "repair-anchor": [false, "none", "preserve", false, "awaited"],
      "link-rebind": [false, "none", "preserve", true, "best-effort"],
      "area-jurisdiction": [true, "lenient", "clear", true, "best-effort"],
      "category-create": [true, "none", "clear", true, "best-effort"],
      "structural-move": [false, "none", "preserve", false, "awaited"],
    };

    it.each(Object.entries(EXPECTED))(
      "%s",
      (kind, [capturesAnchor, capture, verified, gate, rebuild]) => {
        expect(PUBLICATION_POLICY[kind as PublicationIntentKind]).toEqual({
          capturesAnchor,
          capture,
          verified,
          gate,
          rebuild,
        });
      },
    );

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
      expect(fm.generated_at_sha).toBe("abc1234");
      expect(fm.generated_by).toEqual({ agent_id: "fake", version: "1.0" });
      // An Agent cannot mint structural Area status by emitting a role.
      expect(rawOf(result.page.source).role).toBeUndefined();
    });

    it("clears a stale Revalidation attestation when the body is replaced", async () => {
      const result = await prepared(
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
        { slug: "login-flow" },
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
      // ADR-0032: an unstamped `overview` infers `area`, so a content overview
      // has to say so; every other lens leaves the default implicit.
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
      const result = await prepared(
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
        { slug: "login-flow" },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.generated_by).toEqual({ agent_id: "claude", version: "2.1" });
      expect(raw.generated_at_sha).toBe("abc1234");
      expect(raw.parent).toBe("01PARENT");
      // New prose retires the old attestation (ADR-0039).
      expect(raw.verified_at_sha).toBeUndefined();
    });

    it("moves only the verification stamp on a Revalidation", async () => {
      // ADR-0039: Revalidation changes evidence, not prose authorship — so the
      // generation stamp and its attribution must survive untouched.
      const result = await prepared(
        { kind: "revalidate", authority: "human" },
        draft({
          extra: {
            id: IDENTITY.id,
            generated_at_sha: "old1234",
            generated_at: "2026-01-01T00:00:00.000Z",
            generated_by: '{ agent_id: claude, version: "2.1" }',
          },
        }),
        { slug: "login-flow", now: () => new Date("2026-08-15T10:00:00.000Z") },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      expect(raw.generated_at_sha).toBe("old1234");
      expect(raw.generated_at).toBe("2026-01-01T00:00:00.000Z");
      expect(raw.generated_by).toEqual({ agent_id: "claude", version: "2.1" });
      expect(raw.verified_at_sha).toBe("abc1234");
      expect(raw.verified_at).toBe("2026-08-15T10:00:00.000Z");
      expect(raw.verified_by).toBe("human");
      // The fake declares no dirty files, so the source is not vouched clean.
      expect(raw.verified_source_clean).toBe(false);
    });

    it("records a clean working tree on the attestation when git vouches for one", async () => {
      const clean = createFakeGit({ headSha: "abc1234", dirtyFiles: [] });

      const result = await prepared(
        { kind: "revalidate", authority: "direct" },
        draft({ extra: { id: IDENTITY.id, generated_at_sha: "old1234" } }),
        { slug: "login-flow", git: clean },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(rawOf(result.page.source).verified_source_clean).toBe(true);
      expect(preparedAttestation(result.page)).toEqual({
        verifiedAtSha: "abc1234",
        sourceClean: true,
      });
    });

    it("carries attested evidence untouched when re-anchoring a Reference", async () => {
      // A repair changes where a Reference points, and asserts nothing new
      // about freshness — no anchor, no capture, no attestation change.
      const result = await prepared(
        { kind: "repair-anchor" },
        draft({
          extra: {
            id: IDENTITY.id,
            generated_at_sha: "old1234",
            verified_at_sha: "old1234",
            verified_by: "human",
          },
        }),
        { slug: "login-flow", git: createFakeGit({}) },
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
    });

    it("preserves identity and forest position on a direct update", async () => {
      const result = await prepared(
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
        { slug: "login-flow" },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const raw = rawOf(result.page.source);
      // Origin, forest position and role are Consolidation's to change.
      expect(raw.parent).toBe("01PARENT");
      expect(raw.provenance).toBe("agent-expand");
      expect(raw.role).toBe("category");
      expect(raw.generated_at_sha).toBe("abc1234");
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("the Freshness anchor (ADR-0040)", () => {
    it("refuses a write from a branch, naming it and the trunk", async () => {
      const offTrunk = createFakeGit({
        headSha: "abc1234",
        trunk: { headOnTrunk: false, branch: "feature/login" },
      });

      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({}),
        { git: offTrunk },
      );

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("off-trunk");
      expect(result.errors[0]).toContain('branch "feature/login"');
      expect(result.errors[0]).toContain('trunk "main"');
    });

    it("names a detached HEAD as such rather than as a branch", async () => {
      const detached = createFakeGit({
        headSha: "abc1234",
        trunk: { headOnTrunk: false, branch: "HEAD" },
      });

      const result = await resolveAnchor({ cwd, wikiDir, git: detached });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors[0]).toContain("a detached HEAD");
    });

    it("separates 'cannot answer' from 'off trunk'", async () => {
      const noRepo = createFakeGit({});

      const result = await resolveAnchor({ cwd, wikiDir, git: noRepo });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("anchor-unavailable");
      expect(result.errors[0]).toContain("not a git repository");
    });

    // Reads resolve the trunk on the Trunk basis from P5.1 (ADR-0059); every
    // write keeps today's local-trunk rule until P5.2 moves stamping onto the
    // Tracking ref. These pin that no stamping rule moved in between.
    describe("keeps the local-trunk rule while reads move to the Trunk basis", () => {
      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it("ignores a stale CODEWIKI_TRUNK_REMOTE, exactly as before", async () => {
        vi.stubEnv(TRUNK_REMOTE_ENV, "upstream");
        const result = await resolveAnchor({
          cwd,
          wikiDir,
          git: createFakeGit({ headSha: "abc1234", trunk: { remoteRefs: ["origin/main"] } }),
          now: () => new Date("2026-09-24T09:00:00.000Z"),
        });

        expect(result).toEqual({
          ok: true,
          anchor: { sha: "abc1234", at: "2026-09-24T09:00:00.000Z", trunk: "main" },
        });
        expect(JSON.parse(await readFile(join(wikiDir, "policy.json"), "utf8"))).toEqual({
          trunk: "main",
        });
      });

      it("still refuses a clone whose trunk exists only as origin/main", async () => {
        vi.stubEnv(TRUNK_REMOTE_ENV, "");
        const result = await resolveAnchor({
          cwd,
          wikiDir,
          git: createFakeGit({
            headSha: "abc1234",
            trunk: { branches: [], remoteRefs: ["origin/main"], originDefault: "main" },
          }),
        });

        expect(result).toEqual({
          ok: false,
          code: "off-trunk",
          errors: [
            `Cannot determine the trunk for ${cwd}: no origin/HEAD, and neither "main" nor ` +
              `"master" exists locally. Declare one in policy.json (e.g. {"trunk": "develop"}).`,
          ],
        });
        await expect(readFile(join(wikiDir, "policy.json"), "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      });
    });

    it("stamps a carried anchor instead of re-reading HEAD", async () => {
      // Grouped generation mints one anchor for a whole group so every Page is
      // stamped with the commit the Agent actually read, even if HEAD moves.
      const minted = await resolveAnchor({
        cwd,
        wikiDir,
        git: createFakeGit({ headSha: "deadbee" }),
        now: () => new Date("2026-08-15T09:00:00.000Z"),
      });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;

      const moved = createFakeGit({ headSha: "0000fff" });
      const result = await prepared(
        { kind: "generate", identity: IDENTITY },
        draft({}),
        { anchor: minted.anchor, git: moved },
      );

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const fm = frontmatterOf(result.page.source);
      expect(fm.generated_at_sha).toBe("deadbee");
      expect(fm.generated_at).toBe("2026-08-15T09:00:00.000Z");
    });
  });

  /* ---------------------------------------------------------------------- */

  describe("capture and the acceptance gate", () => {
    it("captures hashes for a resolvable citation", async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/login.ts"), "export function login() {\n  return 1;\n}\n");

      const source = [
        "---",
        "title: Login flow",
        "type: module",
        "references:",
        "  - kind: symbol",
        "    path: src/login.ts",
        "    symbol: login",
        "---",
        "",
        "# Login flow",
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

    it("tolerates an unresolvable citation under a lenient intent", async () => {
      const source = [
        "---",
        "title: Login flow",
        "type: module",
        "references:",
        "  - kind: file",
        "    path: src/gone.ts",
        "---",
        "",
        "# Login flow",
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
        "title: Login flow",
        "type: module",
        "generated_at_sha: old1234",
        "references:",
        "  - kind: file",
        "    path: src/gone.ts",
        "---",
        "",
        "# Login flow",
        "",
        "Prose about a file that is not there.",
        "",
      ].join("\n");

      const result = await prepared(
        {
          kind: "refresh",
          generatedBy: { agent_id: "fake", version: "1.0" },
        },
        source,
        { slug: "login-flow" },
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
      await expect(readFile(join(wikiDir, "login-flow.mdx"), "utf8")).rejects.toMatchObject({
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

      expect(written.slug).toBe("login-flow");
      expect(await readFile(written.path, "utf8")).toContain("title: Login flow");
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

      expect(written.slug).toBe("login-flow-2");
    });

    it("overwrites in place when the intent carries a slug", async () => {
      const first = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!first.ok) throw new Error("fixture");
      await publish(first.page, { wikiDir, context: "test" });

      const again = await prepared(
        { kind: "regen-in-place", identity: IDENTITY },
        draft({ body: "Replacement prose for the very same Page." }),
        { slug: "login-flow" },
      );
      if (!again.ok) throw new Error("fixture");
      const written = await publish(again.page, { wikiDir, context: "test" });

      expect(written.slug).toBe("login-flow");
      expect(await readFile(written.path, "utf8")).toContain("Replacement prose");
      const map = JSON.parse(await readFile(join(wikiDir, "index.json"), "utf8"));
      expect(map.pages).toHaveLength(1);
    });

    it("leaves the map to an outer commit when a batch owns publication", async () => {
      const result = await prepared({ kind: "generate", identity: IDENTITY }, draft({}));
      if (!result.ok) throw new Error("fixture");

      await publish(result.page, {
        wikiDir,
        context: "test",
        rebuildRoutingMap: false,
      });

      await expect(readFile(join(wikiDir, "index.json"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      // The hygiene is not the batch's to defer: each member write keeps it.
      expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toContain("/.cache/\n");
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
        { slug: "login-flow" },
      );
      if (!again.ok) throw new Error("fixture");
      await publish(again.page, { wikiDir, context: "test" });
      expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toBe(`${ignore}drafts/\n`);
    });
  });
});
