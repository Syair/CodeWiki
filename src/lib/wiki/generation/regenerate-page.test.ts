/**
 * Regeneration as its own operation (COD-174).
 *
 * The behaviours worth pinning are the ones the `overwriteSlug` flag made hard
 * to reason about: which Page a call can touch, what survives the rewrite, and
 * whether the identity re-stamped at the end is the identity that was checked
 * at the start.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import { stampingGit } from "@/test/stamping-git";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import { generatePage } from "./generate-page";
import type { GenEvent } from "./gen-events";
import { regeneratePage } from "./regenerate-page";
import { scratchDir } from "@/test/scratch-dir";
import { createFakeAgent } from "@/test/agents";
import { holdWikiLock, pastPlainWriteWait } from "@/test/hold-wiki-lock";
import { stateChartBody } from "@/test/state-chart-page";

/** An ordinary clone, HEAD on origin/main, so I2 accepts every stamp. */
let fakeGit: GitPort;

const agentPage = (title: string, body = "Rewritten prose.") =>
  "```mdx\n" +
  `---\ntitle: ${title}\ntype: module\ngenerated_at_sha: abc123\n---\n\n${body}\n` +
  "\n```\n" +
  CODEWIKI_PAGE_COMPLETE;

const stored = (input: {
  id: string;
  title: string;
  type?: string;
  role?: string;
  parent?: string;
  provenance?: string;
  purpose?: string;
  body?: string;
}) =>
  [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    `type: ${input.type ?? "module"}`,
    ...(input.role ? [`role: ${input.role}`] : []),
    ...(input.parent ? [`parent: ${input.parent}`] : []),
    ...(input.provenance ? [`provenance: ${input.provenance}`] : []),
    ...(input.purpose ? [`purpose: ${input.purpose}`] : []),
    "generated_at_sha: abc1234",
    "references: []",
    "---",
    "",
    input.body ?? "Original prose.",
    "",
  ].join("\n");

let cwd: string;
let wikiDir: string;

beforeEach(async () => {
  cwd = await scratchDir("regenerate-page-");
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
  fakeGit = stampingGit({ cwd }).git;
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe("what regeneration preserves", () => {
  it("replaces the content and keeps every piece of structural identity", async () => {
    await writeFile(
      join(wikiDir, "root.mdx"),
      stored({ id: "01JROOT", title: "Root", type: "overview", role: "category" }),
      "utf8",
    );
    await writeFile(
      join(wikiDir, "platform.mdx"),
      stored({
        id: "01JPLATFORM",
        title: "Platform",
        type: "overview",
        role: "area",
        parent: "01JROOT",
        provenance: "structural",
        purpose: "How the platform hangs together",
      }),
      "utf8",
    );

    const result = await regeneratePage({
      authority: "human",
      agent: createFakeAgent({ respond: agentPage("Platform") }),
      topic: "Platform",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "platform",
    });

    expect(result.ok).toBe(true);
    const written = splitPage(await readFile(join(wikiDir, "platform.mdx"), "utf8"))!;
    expect(written.body).toContain("Rewritten prose.");
    expect(written.frontmatter).toMatchObject({
      id: "01JPLATFORM",
      parent: "01JROOT",
      role: "area",
      provenance: "structural",
      purpose: "How the platform hangs together",
    });
  });

  describe("a State chart the Page holds", () => {
    const AUTH = "export function login() {}\nexport function logout() {}\n";
    const before = () =>
      stored({
        id: "01JSIGNIN",
        title: "Sign-in",
        type: "flow",
        body: `What a visitor sees.\n\n${stateChartBody()}`,
      });

    beforeEach(async () => {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src", "auth.ts"), AUTH, "utf8");
      await writeFile(join(wikiDir, "sign-in.mdx"), before(), "utf8");
    });

    it("is shown to the Agent, and a body without it is retried", async () => {
      const agent = createFakeAgent({
        respond: [
          agentPage("Sign-in", "Rewritten prose with no chart."),
          agentPage("Sign-in", `Rewritten prose.\n\n${stateChartBody()}`),
        ],
      });

      const result = await regeneratePage({
        authority: "human",
        agent,
        topic: "Sign-in",
        cwd,
        wikiDir,
        git: fakeGit,
        slug: "sign-in",
      });

      expect(result.ok).toBe(true);
      const [first, retry] = agent.calls.map((call) => call.prompt);
      expect(first).toContain("## State charts this Page owns — keep them");
      expect(first).toContain('"id": "sign-in"');
      expect(retry).toContain('This Page owns the State chart "sign-in"');
      const written = await readFile(join(wikiDir, "sign-in.mdx"), "utf8");
      expect(written).toContain("Rewritten prose.");
      expect(written).toContain("<StateChart");
    });

    it("stays on disk when both attempts leave it out: nothing is written", async () => {
      const result = await regeneratePage({
        authority: "human",
        agent: createFakeAgent({ respond: agentPage("Sign-in", "Rewritten prose with no chart.") }),
        topic: "Sign-in",
        cwd,
        wikiDir,
        git: fakeGit,
        slug: "sign-in",
      });

      expect(result).toMatchObject({ ok: false, phase: "validation" });
      expect(await readFile(join(wikiDir, "sign-in.mdx"), "utf8")).toBe(before());
    });
  });

  it("claims the Page only once a writer holding the lock past a plain write's wait lets go", async () => {
    // The claim is the prior everything this regeneration decides is judged
    // against. Taken unlocked, it could be a Page half-way through another
    // writer's structural change.
    await writeFile(join(wikiDir, "platform.mdx"), stored({ id: "01JPLATFORM", title: "Platform" }), "utf8");
    const agent = createFakeAgent({ respond: agentPage("Platform") });
    const release = await holdWikiLock(wikiDir);
    const regenerating = regeneratePage({
      authority: "human",
      agent,
      topic: "Platform",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "platform",
    });
    await pastPlainWriteWait();
    expect(agent.calls).toHaveLength(0);
    await release();
    expect((await regenerating).ok).toBe(true);
  });

  it("refuses to move a Page under a different Parent", async () => {
    await writeFile(
      join(wikiDir, "root.mdx"),
      stored({ id: "01JROOT", title: "Root", type: "overview", role: "category" }),
      "utf8",
    );
    await writeFile(
      join(wikiDir, "child.mdx"),
      stored({ id: "01JCHILD", title: "Child", parent: "01JROOT" }),
      "utf8",
    );
    const agent = createFakeAgent({ respond: agentPage("Child") });

    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Child",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "child",
      parent: null,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain("Consolidation");
    expect(agent.calls).toHaveLength(0);
  });

  it("publishes nothing over a revision that landed mid-run", async () => {
    // The target used to be read three times, with an Agent run — minutes —
    // between the parent check and the identity re-stamp, so one revision
    // could approve the call and another supply the id. The claim is taken
    // once, up front, and publication writes only while the Page on disk is
    // still the claimed revision: everything this run decided,
    // Monotone capture included, was decided from that one read. A rewrite
    // arriving while the Agent works is kept, not overwritten, and the run
    // ends as a conflict to regenerate again, never as a thrown exception.
    await writeFile(
      join(wikiDir, "solo.mdx"),
      stored({ id: "01JSOLO", title: "Solo", purpose: "The original job" }),
      "utf8",
    );
    const concurrent = stored({ id: "01JIMPOSTOR", title: "Solo", parent: "01JGHOST" });

    let intervened = false;
    const agent = createFakeAgent({
      respond: () => {
        intervened = true;
        writeFileSync(join(wikiDir, "solo.mdx"), concurrent, "utf8");
        return agentPage("Solo");
      },
    });
    const events: GenEvent[] = [];

    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Solo",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "solo",
      onEvent: (event) => events.push(event),
    });

    const message =
      "The Page changed while it was being regenerated; nothing was written. Regenerate again.";
    expect(result).toMatchObject({ ok: false, phase: "conflict", message, errors: [message] });
    expect(events.filter((event) => event.kind === "error")).toEqual([
      { kind: "error", phase: "conflict", message },
    ]);
    expect(events.some((event) => event.kind === "done")).toBe(false);
    expect(intervened).toBe(true);
    expect(await readFile(join(wikiDir, "solo.mdx"), "utf8")).toBe(concurrent);
  });
});

describe("what each operation can reach", () => {
  it("refuses a target that is not there, before spending an Agent call", async () => {
    const agent = createFakeAgent({ respond: agentPage("Ghost") });

    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Ghost",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "ghost",
    });

    expect(result).toMatchObject({ ok: false, phase: "read" });
    expect(agent.calls).toHaveLength(0);
  });

  it("refuses a slug that could escape the wiki directory", async () => {
    const agent = createFakeAgent({ respond: agentPage("Escape") });

    const result = await regeneratePage({
      authority: "human",
      agent,
      topic: "Escape",
      cwd,
      wikiDir,
      git: fakeGit,
      slug: "../outside",
    });

    expect(result).toMatchObject({ ok: false, phase: "validation" });
    expect(agent.calls).toHaveLength(0);
  });

  it("leaves an existing Page alone when fresh generation collides with it", async () => {
    // The point of the split: fresh generation has no argument that reaches an
    // existing Page, so a colliding topic claims a new slug instead of
    // overwriting the Page that holds the old one.
    await writeFile(
      join(wikiDir, "platform.mdx"),
      stored({ id: "01JPLATFORM", title: "Platform", body: "Do not lose me." }),
      "utf8",
    );

    const result = await generatePage({
      authority: "human",
      agent: createFakeAgent({ respond: agentPage("Platform") }),
      topic: "Platform",
      cwd,
      wikiDir,
      git: fakeGit,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.slug).not.toBe("platform");
    const untouched = splitPage(await readFile(join(wikiDir, "platform.mdx"), "utf8"))!;
    expect(untouched.frontmatter.id).toBe("01JPLATFORM");
    expect(untouched.body).toContain("Do not lose me.");
  });
});
