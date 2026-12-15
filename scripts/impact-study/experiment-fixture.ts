import { createHash } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImpactSignals } from "@/lib/wiki/workspace-impact/hint-schema";
import type { ImpactInput } from "@/lib/wiki/workspace-impact/schema";
import { materialize, type Fixture } from "./fixtures";
import type { Scenario } from "./scenarios";

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function studyInput(f: Fixture, spec: Scenario): ImpactInput {
  const base = f.pins[spec.repos[0].name];
  if (spec.input === "commits") return { kind: "commits", base, head: f.pins.change };
  if (spec.input === "diff") return { kind: "diff", base, source: "external", diff: f.diff };
  return { kind: "seeds", seeds: [{ kind: "file", path: spec.file }] };
}

/** Only for offline routing probes. Live D starts from the same diff as A. */
export function offlineSignals(spec: Scenario, diff: string): ImpactSignals {
  if (spec.callerObservations) return spec.callerObservations;
  if (diff.includes("topic:")) return { risk: "event" };
  if (diff.includes("Response.json")) return { risk: "http" };
  return { risk: diff.includes("export ") ? "export" : "unknown" };
}

export async function prepareScenario(spec: Scenario) {
  const f = await materialize(spec);
  const start = performance.now();
  try {
    if (spec.id === "inventory") {
      // The model's read inventory must reflect the same dirty, incomplete checkout as the CLI.
      const replace = async (path: string, text: string) => {
        await writeFile(join(f.root, path), text);
        f.files[path] = text;
      };
      await replace("reservation/index.js", f.files["reservation/index.js"] + "// Review in progress\n");
      await replace("legacy-stock/package.json", f.files["legacy-stock/package.json"].replace("@demo/legacy-stock", "@demo/stock"));
      await rename(join(f.root, "backup"), join(f.root, "missing-backup"));
      for (const path of Object.keys(f.files)) if (path.startsWith("backup/")) delete f.files[path];
    }
    const input = studyInput(f, spec);
    const basis = {
      change: fingerprint([spec.id, input, f.diff]),
      snapshot: fingerprint([Object.entries(f.pins).sort(), Object.entries(f.files).sort(), spec.repos.map(r => !!r.missingMap)]),
    };
    f.prepMs += performance.now() - start;
    return { ...f, basis, input };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

export type ExperimentFixture = Awaited<ReturnType<typeof prepareScenario>>;
