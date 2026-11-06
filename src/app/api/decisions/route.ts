import { NextResponse } from "next/server";
import { handle, HttpError, parseBody } from "@/app/api/http-errors";
import { DECISION_PROVIDERS, DECISION_TASKS } from "@/lib/decisions/catalog";
import { DecisionSettingsSchema, decisionsEnabled } from "@/lib/decisions/settings";
import {
  decisionProviderStatus,
  readDecisionSettings,
  saveDecisionSettings,
  readDecisionHistory,
  type DecisionSetupView,
} from "@/lib/decisions/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const settings = await readDecisionSettings();
    const [{ credential }, history] = await Promise.all([
      decisionProviderStatus(settings), readDecisionHistory(),
    ]);
    return NextResponse.json({
      settings,
      providers: DECISION_PROVIDERS,
      credential,
      history,
    } satisfies DecisionSetupView);
  });
}
export async function PUT(request: Request) {
  return handle(async () => {
    const settings = await parseBody(request, DecisionSettingsSchema);
    const { provider, credential } = await decisionProviderStatus(settings);
    if (decisionsEnabled(settings) && !credential.configured) {
      const previous = await readDecisionSettings();
      // Removing a key must not trap independently enabled steps on. Permit
      // reductions while refusing new activation or provider/model changes.
      const onlyDisabling = previous.provider === settings.provider && previous.model === settings.model &&
        DECISION_TASKS.every((task) => settings.tasks[task] === "off" || settings.tasks[task] === previous.tasks[task]);
      if (!onlyDisabling) {
        throw new HttpError(409, `Configure a ${provider.name} API key before enabling decision acceleration.`);
      }
    }
    await saveDecisionSettings(settings);
    return NextResponse.json({ settings });
  });
}
