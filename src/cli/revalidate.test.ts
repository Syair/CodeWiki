import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { systemGit } from "@/lib/git";
import type { RevalidatePageResult } from "@/lib/wiki/refresh/page-refresh";
import type { revalidatePageOp } from "@/lib/wiki/operations/operations";
import { CliError, EXIT, type CliIo } from "./io";
import { revalidateCommand } from "./revalidate";
import { scratchDir } from "@/test/scratch-dir";

/**
 * The command's own decisions: who may run it, what it passes on, and what it
 * prints for each answer. revalidatePageOp is scripted; its own and page-refresh's tests
 * cover the attestation itself.
 */
describe("codewiki revalidate", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await scratchDir("codewiki-revalidate-");
    await mkdir(join(dir, ".codewiki"));
    await writeFile(join(dir, ".codewiki", "alpha.mdx"), "---\nid: A\ntitle: Alpha\n---\n", "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function revalidate(
    argv: string[],
    answer: RevalidatePageResult,
    opts: { interactive?: boolean; env?: Record<string, string> } = {},
  ) {
    let stdout = "";
    let stderr = "";
    const io: CliIo = {
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
      cwd: dir,
      env: opts.env ?? {},
      interactive: opts.interactive ?? true,
    };
    const page = vi.fn<typeof revalidatePageOp>(async () => answer);
    const code = await revalidateCommand(argv, io, { revalidatePageOp: page, git: systemGit }).catch(
      (err: unknown) => {
        if (err instanceof CliError) {
          stderr += err.message;
          return err.exitCode;
        }
        throw err;
      },
    );
    return { code, stdout, stderr, page };
  }

  const revalidated: RevalidatePageResult = {
    status: "revalidated",
    slug: "alpha",
    url: "/wiki/alpha",
    verifiedAtSha: "0123456789ab",
    sourceClean: true,
  };

  it("revalidates as a person from an interactive terminal", async () => {
    const { code, stdout, page } = await revalidate(["alpha"], revalidated);
    expect(code).toBe(EXIT.ok);
    expect(stdout).toContain("Revalidated alpha at 0123456789ab");
    expect(page.mock.calls[0]![1]).toBe("alpha");
    expect(page.mock.calls[0]![2]).toMatchObject({ authority: "human" });
    expect(page.mock.calls[0]![2]).not.toHaveProperty("confirmation");
  });

  it.each([
    ["in a pipe", [], { interactive: false }],
    ["with --unattended", ["--unattended"], {}],
    ["under CODEWIKI_AUTHORITY=unattended", [], { env: { CODEWIKI_AUTHORITY: "unattended" } }],
  ] as const)("refuses %s without calling the operation", async (_, extra, opts) => {
    const { code, stderr, page } = await revalidate(["alpha", ...extra], revalidated, opts);
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("only a person may Revalidate a Page");
    expect(page).not.toHaveBeenCalled();
  });

  it("prints the confirming command an evidence-missing refusal needs", async () => {
    const { code, stderr } = await revalidate(["alpha"], {
      status: "needs-checkout-remedy",
      slug: "alpha",
      remedy: "fetch-then-confirm",
      code: "evidence-missing",
      values: ["abc123def456"],
      readAt: 1_700_000_000_000,
      message: "Fetch the code repository; abc123def456 is not in this clone.",
    });
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("abc123def456 is not in this clone");
    expect(stderr).toContain("codewiki revalidate alpha --confirm-missing abc123def456 --read-at 1700000000000");
  });

  it("passes a confirmation through", async () => {
    const { code, page } = await revalidate(
      ["alpha", "--confirm-missing", "abc123def456,fedcba987654", "--read-at", "1700000000000"],
      revalidated,
    );
    expect(code).toBe(EXIT.ok);
    expect(page).toHaveBeenCalledWith(
      expect.anything(),
      "alpha",
      expect.objectContaining({
        confirmation: { shas: ["abc123def456", "fedcba987654"], readAt: 1_700_000_000_000 },
      }),
    );
  });

  it("reads a confirmation by the rules every surface applies, lowercasing each sha", async () => {
    // The stored stamps are lowercase hex; an uppercase spelling a person
    // copied must name the same value, exactly as the web app reads it.
    const { code, page } = await revalidate(
      ["alpha", "--confirm-missing", "ABC123DEF456", "--read-at", "1700000000000"],
      revalidated,
    );
    expect(code).toBe(EXIT.ok);
    expect(page).toHaveBeenCalledWith(
      expect.anything(),
      "alpha",
      expect.objectContaining({
        confirmation: { shas: ["abc123def456"], readAt: 1_700_000_000_000 },
      }),
    );
  });

  it.each([
    ["the same sha twice", "abc123def456,ABC123DEF456"],
    ["more shas than any Page holds", Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(8, "0")).join(",")],
  ])("rejects a confirmation listing %s, as the web app does", async (_, shas) => {
    const { code, page } = await revalidate(
      ["alpha", "--confirm-missing", shas, "--read-at", "1700000000000"],
      revalidated,
    );
    expect(code).toBe(EXIT.usage);
    expect(page).not.toHaveBeenCalled();
  });

  it.each([
    [["--confirm-missing", "abc123"], "go together"],
    [["--confirm-missing", "not-a-sha", "--read-at", "1"], "expects commit shas"],
    [["--confirm-missing", "abc123", "--read-at", "soon"], "expects the refusal's read time"],
  ])("rejects a malformed confirmation %j", async (extra, message) => {
    const { code, stderr, page } = await revalidate(["alpha", ...extra], revalidated);
    expect(code).toBe(EXIT.usage);
    expect(stderr).toContain(message);
    expect(page).not.toHaveBeenCalled();
  });

  it("expects exactly one Page slug or id", async () => {
    expect((await revalidate([], revalidated)).code).toBe(EXIT.usage);
    expect((await revalidate(["alpha", "beta"], revalidated)).code).toBe(EXIT.usage);
  });

  it("exits refused for a Page whose evidence does not resolve: nothing was written", async () => {
    const { code, stderr } = await revalidate(["alpha"], {
      status: "invalid",
      errors: ["src/gone.ts: file not found"],
    });
    expect(code).toBe(EXIT.refused);
    expect(stderr).toContain("src/gone.ts: file not found");
  });

  it("exits with the usage status for a Page that is not there, as a thrown not-found does", async () => {
    // Unscripted: the real operation reads the wiki, which has no such Page
    // by slug or id. Naming nothing is a usage error (EXIT_FOR_OUTCOME).
    let stderr = "";
    const io: CliIo = {
      stdout: () => {},
      stderr: (text) => void (stderr += text),
      cwd: dir,
      env: {},
      interactive: true,
    };
    const code = await revalidateCommand(["missing"], io);
    expect(code).toBe(EXIT.usage);
    expect(stderr).toContain('Page "missing" was not found.');
  });
});
