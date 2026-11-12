import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * The Review workbench (ADR-0072) against this repository's own history. The
 * snapshot, discovery, diff, source and wiki reads are the real server; only
 * the Agent endpoints are intercepted, so the journey never calls a model and
 * the Agent's answers are under the test's control.
 *
 * Content-agnostic: the commit pair is the most recent small TypeScript
 * change under src/lib, and candidates are addressed by position.
 */

const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

/** `sha`'s parent, or null where the clone does not hold one. */
function parentOf(sha: string): string | null {
  try {
    return git(["rev-parse", "--verify", "--quiet", `${sha}^`]) || null;
  } catch {
    return null;
  }
}

function smallChange(): { before: string; head: string } {
  // No pathspec: path-limited history rewrites parents, so a merge (CI's
  // pull-request merge ref among them) can pass --no-merges with one parent.
  for (const sha of git(["log", "--no-merges", "-n", "400", "--format=%H"]).split("\n")) {
    const before = parentOf(sha);
    if (!before) continue;
    const files = git(["diff", "--name-only", before, sha]).split("\n").filter(Boolean);
    if (files.length >= 1 && files.length <= 3 && files.every((f) => f.startsWith("src/lib/") && f.endsWith(".ts") && !f.endsWith(".test.ts"))) {
      return { before, head: sha };
    }
  }
  throw new Error("no small src/lib change in recent history");
}

const run = {
  agent: { id: "fake", model: null, effort: null },
  channel: "api",
  revision: "0".repeat(40),
  tools: [{ name: "read_file", args: '{"path":"README.md"}', outcome: "ok", truncated: false, items: null, ms: 4, read: [] }],
  ms: 900,
  usage: null,
};

test("compares two commits, reads around a candidate, and cancels a follow-up, leaving the checkout alone", async ({ page }) => {
  test.setTimeout(180_000);
  const { before, head } = smallChange();
  const status = git(["status", "--porcelain"]);
  const branches = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const explained: string[] = [];
  await page.route("**/api/review/explain*", async (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { cancelled: 0 } });
    const { candidate } = route.request().postDataJSON() as { candidate: string };
    explained.push(candidate);
    await route.fulfill({
      json: {
        ...run,
        status: "explained",
        candidate,
        verdict: "concrete-question",
        question: `Question for ${candidate.slice(0, 6)}`,
        impact: "The changed declaration is used here.",
        supporting: [],
        against: [{ kind: "page", slug: "no-such-page", note: "invented", verified: false, problem: "No such Page at the snapshot wiki" }],
        unknowns: ["Whether the caller is reachable."],
      },
    });
  });
  let asks = 0;
  await page.route("**/api/review/ask", async (route) => {
    const { candidate, question } = route.request().postDataJSON() as { candidate: string; question: string };
    // The first question hangs until the person cancels it.
    if (asks++ === 0) return;
    await route.fulfill({ json: { ...run, status: "answered", candidate, question, answer: "Answered from the snapshot.", evidence: [], unknowns: [] } });
  });

  await page.goto("/review");
  await expect(page.getByRole("heading", { level: 1, name: "Review" })).toBeVisible();
  await page.getByText("Two commits", { exact: true }).click();
  await page.getByLabel("Before").fill(before);
  await page.getByLabel("Head").fill(head);
  await page.getByRole("button", { name: "Compare" }).click();

  const list = page.getByRole("listbox", { name: "Candidates" });
  await expect(list).toBeVisible({ timeout: 120_000 });
  await expect(page.getByText(`${before.slice(0, 8)} → ${head.slice(0, 8)}`)).toBeVisible();
  const options = list.getByRole("option");
  expect(await options.count()).toBeGreaterThan(0);
  await expect.poll(() => explained.length).toBe(Math.min(3, await options.count()));

  // The first candidate: why it is listed, the diff, its source, and the Agent's checked reading.
  await expect(page.getByRole("region", { name: "Why it is listed" })).toBeVisible();
  await expect(page.getByRole("region", { name: /^Diff of / }).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Candidate source" }).locator("pre")).toBeVisible();
  await expect(page.getByText(/unverified: No such Page/)).toBeVisible();
  await page.getByRole("button", { name: "before" }).click();
  await expect(page.getByRole("button", { name: "before" })).toHaveAttribute("aria-pressed", "true");

  // Keyboard: the next candidate.
  await list.focus();
  await page.keyboard.press("ArrowDown");
  if ((await options.count()) > 1) await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");

  // A follow-up, cancelled, then one answered.
  const box = page.getByLabel("Ask about this candidate");
  await box.fill("Is this caller still correct?");
  await box.press("Enter");
  await page.getByRole("button", { name: "Cancel the question" }).click();
  await expect(page.getByText("Cancelled.")).toBeVisible();
  await box.fill("And now?");
  await box.press("Enter");
  await expect(page.getByText("Answered from the snapshot.")).toBeVisible();

  await page.getByRole("tab", { name: /All changes/ }).click();
  await expect(page.getByRole("listbox", { name: "All changes" }).getByRole("option").first()).toBeVisible();
  await page.getByRole("tab", { name: /Candidates/ }).click();

  const accessibility = await new AxeBuilder({ page }).include("#main-content").analyze();
  expect(accessibility.violations.filter((v) => v.impact === "serious" || v.impact === "critical")).toEqual([]);
  await page.screenshot({ path: "screenshots/review-workbench.png" });

  await page.getByRole("button", { name: "Close review" }).click();
  await expect(page.getByRole("button", { name: "Compare" })).toBeVisible();
  expect(git(["status", "--porcelain"])).toBe(status);
  expect(git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])).toBe(branches);
  expect(errors).toEqual([]);
});

test("narrow screens show one column at a time", async ({ page }) => {
  test.setTimeout(180_000);
  const { before, head } = smallChange();
  await page.route("**/api/review/explain*", (route) => route.fulfill({ json: { ...run, status: "failed", candidate: "x", message: "stubbed", cancelled: false } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/review");
  await page.getByText("Two commits", { exact: true }).click();
  await page.getByLabel("Before").fill(before);
  await page.getByLabel("Head").fill(head);
  await page.getByRole("button", { name: "Compare" }).click();
  const list = page.getByRole("listbox", { name: "Candidates" });
  await expect(list).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("region", { name: "Context", exact: true })).toBeHidden();
  await list.getByRole("option").first().click();
  await expect(page.getByRole("region", { name: "Code", exact: true })).toBeVisible();
  await expect(list).toBeHidden();
  await page.getByRole("tab", { name: "Context" }).click();
  await expect(page.getByRole("region", { name: "Context", exact: true })).toBeVisible();
  await page.screenshot({ path: "screenshots/review-workbench-phone.png" });
  // Close it, so its worktrees go now rather than at the next sweep.
  await page.getByRole("button", { name: "Close review" }).click();
  await expect(page.getByRole("button", { name: "Compare" })).toBeVisible();
});
