import { NextResponse } from "next/server";
import { z } from "zod";
import { getDeepSeekCredentialStatus, removeStoredDeepSeekCredential, saveDeepSeekCredential } from "@/lib/agents/credentials";
import { invalidateAgentCache } from "@/lib/agents/detect-cache";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SaveCredential = z
  .object({ apiKey: z.string().trim().min(1).max(4096) })
  .strict();

async function assertNotEnvironmentManaged(): Promise<void> {
  if ((await getDeepSeekCredentialStatus()).source === "environment") {
    throw new HttpError(
      409,
      "DeepSeek is managed by DEEPSEEK_API_KEY. Change the environment variable and restart CodeWiki.",
    );
  }
}

export async function PUT(request: Request) {
  return handle(async () => {
    await assertNotEnvironmentManaged();
    const { apiKey } = SaveCredential.parse(await parseJson<unknown>(request));
    await saveDeepSeekCredential(apiKey);
    invalidateAgentCache();
    return NextResponse.json({ credential: { configured: true, source: "stored" } });
  });
}

export async function DELETE() {
  return handle(async () => {
    await assertNotEnvironmentManaged();
    await removeStoredDeepSeekCredential();
    invalidateAgentCache();
    return NextResponse.json({ credential: { configured: false, source: null } });
  });
}
