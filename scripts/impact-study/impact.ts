import { spawnSync } from "node:child_process";
import { TEST_STATE_DIR_ENV } from "@/lib/util/user-state";
import {
  ImpactExpansionSchema, ImpactHintSchema, type HintContext, type ImpactSignals,
} from "@/lib/wiki/workspace-impact/hint-schema";
import {
  DEFAULT_IMPACT_LIMITS, WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema, type ImpactInput, type WorkspaceImpactSummary,
} from "@/lib/wiki/workspace-impact/schema";
import type { StudyCase } from "./cases";
import type { Fixture } from "./fixtures";

export const budgets = {
  narrow: { depth: 1, items: 1, detailItems: 1, detailBytes: 1024 },
  pilot: { depth: 2, items: 10, detailItems: 5, detailBytes: 8192 },
  defaults: DEFAULT_IMPACT_LIMITS,
};
type Scope = Pick<Fixture, "state" | "workspace">;
export type BoundQuery = { member: string; input: ImpactInput };
export type Work = {
  stages: Record<string, number>; files: number; entries: number; bytes: number; nodes: number; edges: number; paths: number;
};
type Trace = { analyses: Work[]; gitProcesses: number; modelCLIs: number; httpRequests: number; readyMs: number };
export type Budget = keyof typeof budgets;

// Exercise the distributable CLI entry, including process startup, analysis,
// JSON serialization and the cross-process replay contract for detail.
function invoke(scope: Scope, args: string[], input?: string) {
  const start = performance.now();
  const bundle = new URL("./study/cli/cli.mjs", import.meta.url).href;
  const entry = `import { subscribe } from "node:diagnostics_channel";
    import { basename } from "node:path";
    const trace = { analyses: [], gitProcesses: 0, modelCLIs: 0, httpRequests: 0, readyMs: 0 };
    subscribe("codewiki.workspace-impact.analysis", work => trace.analyses.push(work));
    // The constructor publishes before spawnfile exists. Count a successful
    // process start, with Git as a positive control on the same hook.
    subscribe("child_process", ({process: child}) => {
      child.once("spawn", () => {
        const name = basename(child.spawnfile ?? "");
        if (/^(claude|codex)([.](exe|cmd))?$/i.test(name)) trace.modelCLIs++;
        if (/^git([.]exe)?$/i.test(name)) trace.gitProcesses++;
      });
    });
    for (const name of ["undici:request:create", "http.client.request.start"]) subscribe(name, () => trace.httpRequests++);
    const { run } = await import(${JSON.stringify(bundle)});
    trace.readyMs = performance.now();
    process.exitCode = await run(process.argv.slice(1));
    process.stderr.write("impact-trace " + JSON.stringify(trace) + "\\n");`;
  const result = spawnSync(process.execPath, [
    "--input-type=module", "-e", entry, "workspace-impact", ...args, "--workspace", scope.workspace,
  ], {
    env: { ...process.env, [TEST_STATE_DIR_ENV]: scope.state },
    input, encoding: "utf8", timeout: 45_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.status !== 3) throw new Error(`Impact CLI failed with exit ${result.status}`);
  const record = result.stderr.split(/\r?\n/).find(line => line.startsWith("impact-trace "));
  if (!record) throw new Error("Missing impact diagnostics");
  const trace: Trace = JSON.parse(record.slice("impact-trace ".length));
  if (trace.analyses.length && !trace.gitProcesses) throw new Error("Missing Git process diagnostics");
  if (trace.modelCLIs || trace.httpRequests) throw new Error("Impact used an external CLI or HTTP request");
  return {
    data: JSON.parse(result.stdout),
    stats: { ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(result.stdout),
      payloadBytes: Buffer.byteLength(result.stdout.trimEnd()), exit: result.status, ...trace },
  };
}

export function summary(f: Fixture, spec: StudyCase<string>, budget: Budget) {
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
  return { view, context, analysisId, stats: { ...call.stats, viewBytes: Buffer.byteLength(JSON.stringify(view)) } };
}

export function detail(scope: Scope, context: WorkspaceImpactSummary["context"], ids: string[]) {
  const call = invoke(scope, ["detail", "--context", "-", ...ids], JSON.stringify(context));
  const data = WorkspaceImpactDetailSchema.parse(call.data);
  const { workspaceId, analysisId, ...view } = data;
  if (workspaceId !== context?.workspaceId || analysisId !== context.analysisId) throw new Error("Stale detail.");
  return { view, stats: { ...call.stats, viewBytes: Buffer.byteLength(JSON.stringify(view)) } };
}

export function compact(scope: Scope, query: BoundQuery, mode: "hint" | "auto", signals: ImpactSignals = {}) {
  const { input, member } = query;
  const args = input.kind === "commits" ? ["commits", input.base, input.head]
    : input.kind === "diff" ? ["diff", input.base, input.source, "-"] : ["seeds", "-"];
  const stdin = input.kind === "seeds" ? JSON.stringify(input.seeds) : input.kind === "diff" ? input.diff : undefined;
  const call = invoke(scope, [
    mode, "--member", member, "--signals", JSON.stringify(signals),
    "--limits", JSON.stringify({ depth: budgets.pilot.depth }), ...args,
  ], stdin);
  const { context, ...view } = ImpactHintSchema.parse(call.data);
  return { context, view, stats: { ...call.stats, viewBytes: Buffer.byteLength(JSON.stringify(view)) } };
}

export function expand(scope: Scope, context: HintContext, ids: string[]) {
  const call = invoke(scope, ["expand", "--context", "-", ...ids], JSON.stringify(context));
  const data = ImpactExpansionSchema.parse(call.data);
  const { context: echoed, ...view } = data;
  if (!view.overflow && (echoed?.id !== context.id || echoed.workspaceId !== context.workspaceId)) {
    throw new Error("Stale compact expansion.");
  }
  return { view, stats: { ...call.stats, viewBytes: Buffer.byteLength(JSON.stringify(view)) } };
}
