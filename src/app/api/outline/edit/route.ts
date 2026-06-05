import { NextResponse } from "next/server";
import { z } from "zod";
import { getTargetCwd } from "@/lib/wiki/target";
import {
  addDraftPage,
  getState,
  patchDraftPage,
  removeDraftPage,
} from "@/lib/wiki/outline-state";
import { PAGE_TYPES } from "@/lib/wiki/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EditAction = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("rename"),
    id: z.string().min(1),
    title: z.string().min(1).max(120),
  }),
  z.object({
    op: z.literal("delete"),
    id: z.string().min(1),
  }),
  z.object({
    op: z.literal("update"),
    id: z.string().min(1),
    purpose: z.string().optional(),
    topic: z.string().optional(),
    type: z.enum(PAGE_TYPES).optional(),
  }),
  z.object({
    op: z.literal("add"),
    title: z.string().min(1).max(120),
    type: z.enum(PAGE_TYPES).default("flow"),
    topic: z.string().min(1),
    purpose: z.string().default(""),
  }),
]);

type EditAction = z.infer<typeof EditAction>;

/**
 * POST /api/outline/edit
 *
 * Mutates the draft outline. Only valid while phase === "review". Body is
 * one of the discriminated EditAction variants.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const parsed = EditAction.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid edit",
        issues: parsed.error.issues.map(
          (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
        ),
      },
      { status: 400 },
    );
  }

  const cwd = await getTargetCwd();
  const state = getState(cwd);
  if (state.phase !== "review") {
    return NextResponse.json(
      { error: `Cannot edit outline in phase "${state.phase}"` },
      { status: 409 },
    );
  }

  const action = parsed.data;
  switch (action.op) {
    case "rename": {
      const ok = patchDraftPage(cwd, action.id, { title: action.title });
      if (!ok) return new Response("Page not found", { status: 404 });
      break;
    }
    case "delete": {
      const ok = removeDraftPage(cwd, action.id);
      if (!ok) return new Response("Page not found", { status: 404 });
      break;
    }
    case "update": {
      const patch: { purpose?: string; topic?: string; type?: (typeof PAGE_TYPES)[number] } = {};
      if (action.purpose !== undefined) patch.purpose = action.purpose;
      if (action.topic !== undefined) patch.topic = action.topic;
      if (action.type !== undefined) patch.type = action.type;
      const ok = patchDraftPage(cwd, action.id, patch);
      if (!ok) return new Response("Page not found", { status: 404 });
      break;
    }
    case "add": {
      addDraftPage(cwd, {
        origin: "user",
        title: action.title,
        type: action.type,
        purpose: action.purpose,
        topic: action.topic,
        candidate_references: [],
      });
      break;
    }
  }

  return NextResponse.json(getState(cwd));
}
