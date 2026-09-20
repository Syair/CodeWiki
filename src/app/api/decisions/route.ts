import { NextResponse } from "next/server";
import { handle, HttpError, parseJson } from "@/app/api/http";
import { DECISION_PROVIDERS } from "@/lib/decisions/catalog";
import { DecisionSettingsSchema, decisionsEnabled } from "@/lib/decisions/settings";
import { readDecisionSettings, saveDecisionSettings, readDecisionHistory } from "@/lib/decisions/store";
import { getProviderCredentialStatus } from "@/lib/agents/credentials";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const settings = await readDecisionSettings();
    const provider = DECISION_PROVIDERS.find((item) => item.id === settings.provider)!;
    const [credential, history] = await Promise.all([
      getProviderCredentialStatus(provider.id), readDecisionHistory(),
    ]);
    return NextResponse.json({ settings, providers: DECISION_PROVIDERS, credential, history });
  });
}
export async function PUT(request: Request) {
  return handle(async () => {
    const settings = DecisionSettingsSchema.parse(await parseJson<unknown>(request));
    const provider = DECISION_PROVIDERS.find((item) => item.id === settings.provider)!;
    if (decisionsEnabled(settings) && !(await getProviderCredentialStatus(provider.id)).configured) {
      throw new HttpError(409, `Configure a ${provider.name} API key before enabling decision acceleration.`);
    }
    await saveDecisionSettings(settings);
    return NextResponse.json({ settings });
  });
}
