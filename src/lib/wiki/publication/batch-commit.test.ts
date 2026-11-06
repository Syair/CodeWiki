import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { preparedCreate } from "@/test/prepared-page";
import { scratchDir } from "@/test/scratch-dir";
import { readCommittedRoutingMap } from "@/test/routing-map-file";
import type { WrittenPage } from "./publication";

// Called through: the mock only reports another holder's lock as busy, which a
// real holder would take a transaction's whole wait to produce.
const lock = vi.hoisted(() => ({ busy: false }));
vi.mock("@/lib/wiki/store/write-lock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki/store/write-lock")>();
  return {
    ...actual,
    withWikiWriteOrBusy: vi.fn((...args: Parameters<typeof actual.withWikiWriteOrBusy>) =>
      lock.busy ? Promise.resolve({ ok: false, reason: "busy" }) : actual.withWikiWriteOrBusy(...args),
    ),
  };
});

const { commitWikiBatch } = await import("./batch-commit");

let cwd: string;
let wikiDir: string;

beforeEach(async () => {
  vi.clearAllMocks();
  lock.busy = false;
  cwd = await scratchDir("batch-commit-");
  wikiDir = join(cwd, ".codewiki");
  await mkdir(wikiDir, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

/** A rebuild that cannot write: `index.json` is a directory. */
const breakTheMap = () => mkdir(join(wikiDir, "index.json"), { recursive: true });

const pages = async () => (await readdir(wikiDir)).filter((file) => file.endsWith(".mdx")).sort();

/** A member that hands back an accepted create titled `title`. */
const create = (title: string) => async () => ({
  page: await preparedCreate({ cwd, wikiDir, title }),
  landed: (written: WrittenPage) => written.slug,
});

describe("commitWikiBatch", () => {
  it("lands every member's Page and publishes one map that holds them all", async () => {
    const result = await commitWikiBatch(wikiDir, ["Alpha", "Beta", "Gamma"].map(create));

    expect(result).toEqual({
      ok: true,
      results: ["alpha", "beta", "gamma"].map((value) => ({ ok: true, value, changed: true })),
    });
    expect(await pages()).toEqual(["alpha.mdx", "beta.mdx", "gamma.mdx"]);
    expect((await readCommittedRoutingMap(wikiDir))?.pages.map((page) => page.slug)).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("isolates one failed member and lands its siblings", async () => {
    const result = await commitWikiBatch(wikiDir, [
      create("Alpha"),
      async () => {
        throw new Error("evidence changed");
      },
      create("Gamma"),
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.results.map((entry) => entry.ok)).toEqual([true, false, true]);
    expect(await pages()).toEqual(["alpha.mdx", "gamma.mdx"]);
    expect((await readCommittedRoutingMap(wikiDir))?.pages.map((page) => page.slug)).toEqual([
      "alpha",
      "gamma",
    ]);
  });

  it("records a member that decided against writing, and rebuilds nothing for it", async () => {
    const result = await commitWikiBatch(wikiDir, [async () => ({ page: null, value: "conflict" })]);

    expect(result).toEqual({ ok: true, results: [{ ok: true, value: "conflict", changed: false }] });
    expect(await readCommittedRoutingMap(wikiDir)).toBeNull();
  });

  it("returns busy without running a member", async () => {
    lock.busy = true;
    const member = vi.fn(create("Alpha"));

    await expect(commitWikiBatch(wikiDir, [member])).resolves.toEqual({ ok: false, reason: "busy" });
    expect(member).not.toHaveBeenCalled();
    expect(await pages()).toEqual([]);
  });

  it("surfaces a failed best-effort rebuild without failing the landed Pages", async () => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    // Broken once the member has prepared, so only the rebuild meets it.
    const result = await commitWikiBatch(wikiDir, [
      async () => {
        const decision = await create("Alpha")();
        await breakTheMap();
        return decision;
      },
    ]);

    expect(result).toMatchObject({ ok: true });
    expect(await pages()).toEqual(["alpha.mdx"]);
    expect(reported).toHaveBeenCalledWith(expect.stringContaining("batch commit"), expect.any(Error));
  });

  it("reports a hook failure instead of marking the batch done, and still rebuilds what landed", async () => {
    const afterMembers = vi.fn(async ({ transaction }: { transaction: { delete(slug: string): void; flush(): Promise<unknown> } }) => {
      // The hook's rollback lands through the batch's transaction.
      transaction.delete("alpha");
      await transaction.flush();
      throw new Error("CrossLink reconciliation failed");
    });

    await expect(
      commitWikiBatch(wikiDir, [create("Alpha")], { afterMembers }),
    ).resolves.toMatchObject({ ok: false, reason: "hook-error" });
    expect(afterMembers).toHaveBeenCalledTimes(1);
    expect(await pages()).toEqual([]);
    expect((await readCommittedRoutingMap(wikiDir))?.pages).toEqual([]);
    expect(await readFile(join(wikiDir, ".gitignore"), "utf8")).toContain("/.cache/\n");
  });
});
