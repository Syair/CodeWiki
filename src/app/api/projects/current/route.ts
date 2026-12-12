import { NextResponse } from "next/server";
import { z } from "zod";
import { setCurrentProject } from "@/lib/projects/registry";
import { selectOpenableDefault } from "@/lib/wiki/workspace/project-checkouts";
import { handle, parseBody } from "@/app/api/http-errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handle(async () => {
    const { path, requireOwnCheckout } = await parseBody(req, z.object({
      path: z.string().min(1), requireOwnCheckout: z.boolean().optional(),
    }));
    const select = requireOwnCheckout ? selectOpenableDefault : setCurrentProject;
    return NextResponse.json(await select(path));
  });
}
