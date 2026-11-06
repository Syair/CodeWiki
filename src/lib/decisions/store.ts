import { mkdir, readFile } from "node:fs/promises";
import { userStateDir } from "@/lib/util/user-state";
import { join } from "node:path";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { OperationError } from "@/lib/outcome";
import {
  DecisionSettingsSchema,
  StoredDecisionSettingsSchema,
  DEFAULT_DECISION_SETTINGS,
  decisionsEnabled,
  type DecisionSettings,
} from "./settings";
import { DecisionReviewReportSchema, type DecisionReviewReport } from "./report";
import { DECISION_PROVIDERS, DECISION_TASKS } from "./catalog";
import { getProviderCredentialStatus, type CredentialStatus } from "@/lib/credentials/store";

const settingsPath = () => join(userStateDir(), "decisions.json");
const historyPath = () => join(userStateDir(), "decision-history.json");

/** A missing or invalid configuration never enables external requests. */
export async function readDecisionSettings(): Promise<DecisionSettings> {
  try {
    return StoredDecisionSettingsSchema.parse(JSON.parse(await readFile(settingsPath(), "utf8")));
  } catch {
    return { ...DEFAULT_DECISION_SETTINGS, tasks: { ...DEFAULT_DECISION_SETTINGS.tasks } };
  }
}
/**
 * The decision provider `settings` name and whether its API key is
 * configured: what every surface that gates on a usable provider reads (the
 * settings routes, Consolidation's review). The settings schema only admits
 * a declared provider, so the lookup cannot miss.
 */
export async function decisionProviderStatus(settings: DecisionSettings): Promise<{
  provider: (typeof DECISION_PROVIDERS)[number];
  credential: CredentialStatus;
}> {
  const provider = DECISION_PROVIDERS.find((item) => item.id === settings.provider)!;
  return { provider, credential: await getProviderCredentialStatus(provider.id) };
}

/**
 * What `GET /api/decisions` answers, which the route builds and the setup
 * surface reads: the settings, every provider the catalog declares (its
 * browser-safe metadata), whether the chosen provider's key is configured,
 * and the recent review reports.
 */
export type DecisionSetupView = {
  settings: DecisionSettings;
  providers: typeof DECISION_PROVIDERS;
  credential: CredentialStatus;
  history: DecisionReviewReport[];
};

/**
 * Whether `next` only turns steps off relative to `previous`: the same
 * provider and model, and every task either off or as it was.
 */
function onlyDisables(previous: DecisionSettings, next: DecisionSettings): boolean {
  return previous.provider === next.provider && previous.model === next.model &&
    DECISION_TASKS.every((task) => next.tasks[task] === "off" || next.tasks[task] === previous.tasks[task]);
}

/**
 * Persist `value`. Enabling decision acceleration needs its provider's key, so
 * a keyless save that enables anything is a conflict — except one that only
 * disables: removing a key must not trap independently enabled steps on, so
 * reductions are permitted while new activation and provider or model changes
 * are refused. The previous settings are read under the store's lock, so two
 * saves cannot each judge against a state the other replaced.
 */
export async function saveDecisionSettings(value: DecisionSettings): Promise<void> {
  const validated = DecisionSettingsSchema.parse(value);
  const { provider, credential } = await decisionProviderStatus(validated);
  await withCrossProcessLock(join(userStateDir(), ".locks", "decisions"), async () => {
    if (decisionsEnabled(validated) && !credential.configured &&
      !onlyDisables(await readDecisionSettings(), validated)) {
      throw new OperationError("conflict", `Configure a ${provider.name} API key before enabling decision acceleration.`);
    }
    await mkdir(userStateDir(), { recursive: true });
    await atomicReplace(settingsPath(), JSON.stringify(validated, null, 2));
  });
}

/** Only bounded counters are persisted; never page content, prompts, or credentials. */
export async function recordDecisionReview(report: DecisionReviewReport): Promise<void> {
  await withCrossProcessLock(join(userStateDir(), ".locks", "decision-history"), async () => {
    const history = await readDecisionHistory();
    await mkdir(userStateDir(), { recursive: true });
    const safe = DecisionReviewReportSchema.parse(report);
    await atomicReplace(historyPath(), JSON.stringify([safe, ...history].slice(0, 50), null, 2));
  }, { waitMs: 150 });
}
export async function readDecisionHistory(): Promise<DecisionReviewReport[]> {
  try {
    const value: unknown = JSON.parse(await readFile(historyPath(), "utf8"));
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
