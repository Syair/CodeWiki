import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepRecord, type RefreshRecord } from "@/test/sweep-record";
import { run } from "./main";
import { renderPrBody } from "./pr-body";
import { SweepReportSchema } from "./sweep-schema";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function record(edit: (report: RefreshRecord) => void = () => {}) {
  const report = sweepRecord(SHA);
  edit(report);
  return SweepReportSchema.parse(report);
}

describe("renderPrBody", () => {
  it("names the Run anchor, the Agent and each Page's outcome", () => {
    const body = renderPrBody(record());
    expect(body).toContain("Refreshed **1 of 1 Page** with `claude` (opus, high) at Run anchor `origin/main@0123456789ab`.");
    expect(body).toContain("- Lag counted at `origin/main@0123456789ab` · in-repo");
    expect(body).toContain("- 1 of 1 citing Page needed attention (1 refresh)");
    expect(body).toContain("| `alpha` | updated | 1 | Refreshed 1 localized edit. |");
    expect(body).toContain("- [ ] Each refreshed Page's edits match the code at `origin/main@0123456789ab`");
    expect(body).toContain("- [ ] `codewiki index --check` passes");
  });

  it("puts a person's follow-up for each Page the run could not finish on the checklist", () => {
    const body = renderPrBody(
      record((report) => {
        report.run.pages.push(
          { slug: "beta", status: "revalidation-required", message: "Still | accurate\nas written.", editsApplied: null },
          { slug: "gamma", status: "needs-full-repair", message: "Too much changed.", editsApplied: null },
        );
        report.run.stoppedBy = "max-agent-calls";
        report.selection.deferred.push({ slug: "delta", staleRatio: 0.2, lagCommits: null });
        report.selection.skipped.push({ slug: "omega", reason: "regenerate", detail: "Stale and far behind" });
      }),
    );
    expect(body).toContain("| `beta` | revalidation-required | – | Still \\| accurate as written. |");
    expect(body).toContain("run `codewiki revalidate beta` from a terminal");
    expect(body).toContain("`gamma`: needs a full repair");
    expect(body).toContain("- Stopped early: max-agent-calls.");
    expect(body).toContain("- Deferred past --max-pages: `delta`");
    expect(body).toContain("- `omega`: regenerate (Stale and far behind)");
  });

  it("says a run that selected nothing changed nothing", () => {
    const body = renderPrBody(
      SweepReportSchema.parse({ ...sweepRecord(SHA), run: null }),
    );
    expect(body).toContain("this run changed nothing");
    expect(body).not.toContain("### Pages");
  });
});

describe("codewiki pr-body", () => {
  let dir: string;
  const io = () => {
    const out = { stdout: "", stderr: "" };
    return {
      out,
      io: {
        stdout: (text: string) => void (out.stdout += text),
        stderr: (text: string) => void (out.stderr += text),
        cwd: dir,
        env: {},
        interactive: false,
      },
    };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "codewiki-pr-body-"));
    await writeFile(join(dir, "sweep.json"), JSON.stringify(sweepRecord(SHA)), "utf8");
    await writeFile(
      join(dir, "dry.json"),
      JSON.stringify({ ...sweepRecord(SHA), mode: "dry-run", run: null }),
      "utf8",
    );
    await writeFile(join(dir, "other.json"), JSON.stringify({ schemaVersion: 1, pages: [] }), "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("prints the body for a refresh record", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "sweep.json"], cli)).toBe(0);
    expect(out.stdout).toContain("## CodeWiki sweep");
  });

  it("refuses a dry run, which changed no Page", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "dry.json"], cli)).toBe(64);
    expect(out.stderr).toContain("records a dry run");
  });

  it("refuses a file that is not a sweep record", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "other.json"], cli)).toBe(64);
    expect(out.stderr).toContain("is not a codewiki sweep --json record");
  });

  it("requires --from", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body"], cli)).toBe(64);
    expect(out.stderr).toContain("--from <sweep.json> is required");
  });
});
