import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { atomicReplace } from "@/lib/wiki/atomic-file";
import { DecisionSettingsSchema, StoredDecisionSettingsSchema, DEFAULT_DECISION_SETTINGS, type DecisionSettings } from "./settings";
import { DecisionReviewReportSchema, type DecisionReviewReport } from "./report";

const directory = join(homedir(), ".codewiki");
const settingsPath = join(directory, "decisions.json");
const historyPath = join(directory, "decision-history.json");

/** A missing or invalid configuration never enables external requests. */
export async function readDecisionSettings(): Promise<DecisionSettings> {
  try {
    return StoredDecisionSettingsSchema.parse(JSON.parse(await readFile(settingsPath, "utf8")));
  } catch {
    return { ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks } };
  }
}
export async function saveDecisionSettings(value: DecisionSettings): Promise<void> {
  const validated = DecisionSettingsSchema.parse(value);
  await withCrossProcessLock(join(directory, ".locks", "decisions"), async () => {
    await mkdir(directory, { recursive: true });
    await atomicReplace(settingsPath, JSON.stringify(validated, null, 2));
  });
}

/** Only bounded counters are persisted; never page content, prompts, or credentials. */
export async function recordDecisionReview(report: DecisionReviewReport): Promise<void> {
  await withCrossProcessLock(join(directory, ".locks", "decision-history"), async () => {
    const history = await readDecisionHistory();
    await mkdir(directory, { recursive: true });
    const safe = DecisionReviewReportSchema.parse(report);
    await atomicReplace(historyPath, JSON.stringify([safe, ...history].slice(0, 50), null, 2));
  }, { waitMs: 150 });
}
export async function readDecisionHistory(): Promise<DecisionReviewReport[]> {
  try {
    const value: unknown = JSON.parse(await readFile(historyPath, "utf8"));
    if (!Array.isArray(value)) return [];
    // Written exclusively by recordDecisionReview. Do not return arbitrary local fields.
    return value.filter((row) => row && typeof row === "object")
      .flatMap((row) => {
        const parsed = DecisionReviewReportSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      }).slice(0, 50);
  } catch {
    return [];
  }
}
