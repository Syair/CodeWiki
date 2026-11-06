import { NextResponse } from "next/server";
import { z } from "zod";
import { handle, HttpError, parseJson } from "@/app/api/http-errors";
import { getProviderCredentialStatus, saveProviderCredential, removeStoredProviderCredential } from "@/lib/agents/credentials";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const SaveCredential = z.object({ apiKey: z.string().trim().min(1).max(4096) }).strict();
async function assertEditable() {
  if ((await getProviderCredentialStatus("typesafe")).source === "environment") {
    throw new HttpError(409, "TypeSafe is managed by TYPESAFE_API_KEY. Change the environment variable and restart CodeWiki.");
  }
}
export async function PUT(request: Request) {
  return handle(async () => {
    await assertEditable();
    const { apiKey } = SaveCredential.parse(await parseJson<unknown>(request));
    await saveProviderCredential("typesafe", apiKey);
    return NextResponse.json({ credential: { configured: true, source: "stored" } });
  });
}
export async function DELETE() {
  return handle(async () => {
    await assertEditable();
    await removeStoredProviderCredential("typesafe");
    return NextResponse.json({ credential: { configured: false, source: null } });
  });
}
