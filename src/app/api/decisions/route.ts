import { NextResponse } from "next/server";
import { handle, parseBody } from "@/app/api/http-errors";
import { DECISION_PROVIDERS } from "@/lib/decisions/catalog";
import { DecisionSettingsSchema } from "@/lib/decisions/settings";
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
    // A keyless save that would enable anything is the store's own refusal (409).
    await saveDecisionSettings(settings);
    return NextResponse.json({ settings });
  });
}
