import { mkdir, readFile } from "node:fs/promises";
import { userStateDir } from "@/lib/util/user-state";
import { join } from "node:path";
import { withCrossProcessLock } from "@/lib/fs/cross-process-lock";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { DecisionSettingsSchema, StoredDecisionSettingsSchema, DEFAULT_DECISION_SETTINGS, type DecisionSettings } from "./settings";
import { DecisionReviewReportSchema, type DecisionReviewReport } from "./report";
import { DECISION_PROVIDERS } from "./catalog";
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

export async function saveDecisionSettings(value: DecisionSettings): Promise<void> {
  const validated = DecisionSettingsSchema.parse(value);
  await withCrossProcessLock(join(userStateDir(), ".locks", "decisions"), async () => {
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
