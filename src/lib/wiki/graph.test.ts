import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPageGraph, extractCrossLinkTargets, suggestRepoint } from "./graph";
import { WIKI_DIR } from "./read";

describe("suggestRepoint", () => {
  const titles = [
    { title: "Drift Detection & the Reader Shell", slug: "drift" },
    { title: "Outline pipeline & plan phase", slug: "outline" },
    { title: "How CodeWiki Runs an Agent", slug: "agent" },
  ];

  it("flags a case/punctuation-only difference as a confident match", () => {
    // Differs only in casing → safe one-click + bulk re-point.
    expect(suggestRepoint("how codewiki runs an agent", titles)).toEqual({
      title: "How CodeWiki Runs an Agent",
      slug: "agent",
      confident: true,
    });
  });

  it("offers a strong token match as a non-confident (review) suggestion", () => {
    const s = suggestRepoint("Outline Pipeline", titles);
    expect(s).toMatchObject({ title: "Outline pipeline & plan phase", confident: false });
  });

  it("returns null when nothing is close", () => {
    expect(suggestRepoint("Stripe checkout flow", titles)).toBeNull();
    expect(suggestRepoint("MCP Server", titles)).toBeNull();
  });

  it("returns null for an empty/punctuation-only target", () => {
    expect(suggestRepoint("—", titles)).toBeNull();
  });
});

describe("extractCrossLinkTargets", () => {
  it("matches double quotes, single quotes, and braced literals", () => {
    const body = [
      '<CrossLink page="Login flow" />',
      "<CrossLink page='Request lifecycle' />",
      '<CrossLink page={"Data pipeline"} />',
    ].join("\n");
    expect(extractCrossLinkTargets(body)).toEqual([
      "Login flow",
      "Request lifecycle",
      "Data pipeline",
    ]);
  });

  it("ignores CrossLinks inside fenced code blocks", () => {
    const body = [
      "```mdx",
      '<CrossLink page="Example in docs" />',
      "```",
      '<CrossLink page="Real link" />',
    ].join("\n");
    expect(extractCrossLinkTargets(body)).toEqual(["Real link"]);
  });

  it("skips empty targets", () => {
    expect(extractCrossLinkTargets('<CrossLink page="" />')).toEqual([]);
  });
});

describe("checkPageGraph", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-graph-"));
    await mkdir(join(dir, ".codewiki"), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function page(
    slug: string,
    title: string,
    type: string,
    body: string,
  ): Promise<void> {
    const source = `---\ntitle: ${title}\ntype: ${type}\ngenerated_at_sha: abc1234\nreferences: []\n---\n\n${body}\n`;
    await writeFile(join(dir, ".codewiki", `${slug}.mdx`), source, "utf8");
  }

  it("reports a healthy graph when links resolve and pages are reachable", async () => {
    await page(
      "overview",
      "Overview",
      "overview",
      '<CrossLink page="Login flow" />',
    );
    await page(
      "login-flow",
      "Login flow",
      "flow",
      '<CrossLink page="Overview" />',
    );

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans).toEqual([]);
    expect(health.nodes).toHaveLength(2);
  });

  it("flags a CrossLink whose target title matches no page", async () => {
    await page(
      "login-flow",
      "Login flow",
      "flow",
      '<CrossLink page="Password reset" />',
    );

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    expect(health.dangling).toEqual([
      {
        fromSlug: "login-flow",
        fromTitle: "Login flow",
        target: "Password reset",
        suggestion: null,
      },
    ]);
  });

  it("flags unreachable pages as orphans but exempts the overview", async () => {
    await page("overview", "Overview", "overview", "No links here.");
    await page("login-flow", "Login flow", "flow", "None here either.");

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    expect(health.orphans).toEqual([
      { slug: "login-flow", title: "Login flow", type: "flow" },
    ]);
  });

  it("does not let a self-link rescue a page from orphanhood", async () => {
    await page(
      "login-flow",
      "Login flow",
      "flow",
      '<CrossLink page="Login flow" />',
    );

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    expect(health.dangling).toEqual([]);
    expect(health.orphans.map((o) => o.slug)).toEqual(["login-flow"]);
  });

  it("counts inbound links per page", async () => {
    await page("overview", "Overview", "overview", '<CrossLink page="Auth" />');
    await page("login-flow", "Login flow", "flow", '<CrossLink page="Auth" />');
    await page("auth", "Auth", "module", "Linked from both.");

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    const auth = health.nodes.find((n) => n.slug === "auth")!;
    expect(auth.inboundCount).toBe(2);
  });

  it("skips pages with unparseable frontmatter", async () => {
    await writeFile(
      join(dir, ".codewiki", "bad.mdx"),
      "no frontmatter at all",
      "utf8",
    );
    await page("login-flow", "Login flow", "flow", "Body.");

    const health = await checkPageGraph(join(dir, WIKI_DIR));
    expect(health.nodes.map((n) => n.slug)).toEqual(["login-flow"]);
  });
});
