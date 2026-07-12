import { NextResponse } from "next/server";
import { handle, HttpError, parseJson, requireProjectTarget } from "@/app/api/http";
import { setCloudProjectBinding } from "@/lib/projects/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request) {
  return handle(async () => {
    const [{ project }, body] = await Promise.all([
      requireProjectTarget(),
      parseJson<{ cloudProjectId?: string | null }>(request),
    ]);
    if (body.cloudProjectId !== null && typeof body.cloudProjectId !== "string") {
      throw new HttpError(400, "Missing Cloud project id");
    }
    const updated = await setCloudProjectBinding(
      project.path,
      body.cloudProjectId ?? null,
    );
    return NextResponse.json({ cloudProjectId: updated.cloudProjectId ?? null });
  });
}
