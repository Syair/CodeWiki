import { spawnSync } from "node:child_process";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import {
  DEFAULT_IMPACT_LIMITS, WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema, type WorkspaceImpactSummary,
} from "@/lib/wiki/workspace-impact/schema";
import type { StudyCase } from "./cases";
import type { Fixture } from "./fixtures";

export const budgets = {
  narrow: { depth: 1, items: 1, detailItems: 1, detailBytes: 1024 },
  pilot: { depth: 2, items: 10, detailItems: 5, detailBytes: 8192 },
  defaults: DEFAULT_IMPACT_LIMITS,
};
type Scope = Pick<Fixture, "state" | "workspace">;
export type Budget = keyof typeof budgets;

// Exercise the distributable CLI entry, including process startup, analysis,
// JSON serialization and the cross-process replay contract for detail.
function invoke(scope: Scope, args: string[], input?: string) {
  const start = performance.now();
  const bundle = new URL("./study/cli/cli.mjs", import.meta.url).href;
  const entry = `import { run } from ${JSON.stringify(bundle)}; process.exitCode = await run(process.argv.slice(1));`;
  const result = spawnSync(process.execPath, [
    "--input-type=module", "-e", entry, "workspace-impact", ...args, "--workspace", scope.workspace,
  ], {
    env: { ...process.env, [TEST_STATE_DIR_ENV]: scope.state },
    input, encoding: "utf8", timeout: 45_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 3) throw new Error(`Impact CLI ${result.status}: ${result.stderr}`);
  return {
    data: JSON.parse(result.stdout),
    stats: { ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(result.stdout), exit: result.status },
  };
}

export function summary(f: Fixture, spec: StudyCase, budget: Budget) {
  const base = f.pins[spec.repos[0].name];
  const [args, input] = spec.input === "commits"
    ? [["commits", base, f.pins.change], undefined] as const
    : spec.input === "seeds"
      ? [["seeds", "-"], JSON.stringify([{ kind: "file", path: spec.file }])] as const
      : [["diff", base, "external", "-"], f.diff] as const;
  const call = invoke(f, [
    "summary", "--member", f.member, "--limits", JSON.stringify(budgets[budget]), ...args,
  ], input);
  const data = WorkspaceImpactSummarySchema.parse(call.data);
  if (!data.context || !data.analysisId || data.members.length !== spec.repos.length) {
    throw new Error("Expected an expandable summary for all study members.");
  }
  const { context, analysisId, workspaceId, ...view } = data;
  if (workspaceId !== context.workspaceId) throw new Error("Summary and context disagree.");
  return { view, context, analysisId, stats: call.stats };
}

export function detail(scope: Scope, context: WorkspaceImpactSummary["context"], ids: string[]) {
  const call = invoke(scope, ["detail", "--context", "-", ...ids], JSON.stringify(context));
  const data = WorkspaceImpactDetailSchema.parse(call.data);
  const { workspaceId, analysisId, ...view } = data;
  if (workspaceId !== context?.workspaceId || analysisId !== context.analysisId) throw new Error("Stale detail.");
  return { view, stats: call.stats };
}
