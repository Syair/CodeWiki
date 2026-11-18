/**
 * The server half of a process-owned run endpoint (`@/lib/runs/run-store`),
 * twin of the browser's `createRunClient`: every run speaks the same three
 * verbs on the project its request names. POST starts one (202 + its snapshot, or a
 * `busy` refusal while one is already in flight), GET reads `{ run }`, and
 * DELETE cancels it: a request disconnect never stops a run, since its abort
 * signal belongs to the store. A run family names only how a request becomes
 * its start input.
 */

import { NextResponse } from "next/server";
import type { z } from "zod";
import { OperationError } from "@/lib/outcome";
import type { RunRead } from "@/lib/runs/run-model";
import { handle, parseBody } from "./http-errors";
import { requireProjectTarget, type ProjectTarget } from "./preamble";

/** A run store's verbs, keyed by project path. */
type RunVerbs<TSnapshot, TInput> = {
  start(input: TInput): { ok: boolean; snapshot: TSnapshot };
  get(projectPath: string): TSnapshot | null;
  cancel(projectPath: string): TSnapshot | null;
};

export function runRoute<TSnapshot, TInput, S extends z.ZodType>(config: {
  run: RunVerbs<TSnapshot, TInput>;
  /** What is in flight, as the busy refusal names it ("A Page refresh run"). */
  name: string;
  /** The start body; checked before the project is resolved, so a malformed one is a 400 first. */
  body: S;
  /** The parsed body as the run's start input on `target`; throws to refuse it. */
  input(body: z.output<S>, target: ProjectTarget): Promise<TInput>;
}): {
  POST: (req: Request) => Promise<Response>;
  GET: (req: Request) => Promise<Response>;
  DELETE: (req: Request) => Promise<Response>;
} {
  const context = `api/run ${config.name}`;
  return {
    POST: (req) =>
      handle(async () => {
        const body = await parseBody(req, config.body);
        const started = config.run.start(await config.input(body, await requireProjectTarget(req)));
        if (!started.ok) throw new OperationError("busy", `${config.name} is already in progress`);
        return NextResponse.json(started.snapshot, { status: 202 });
      }, context),
    // The latest run for this project; survives navigation and reloads.
    GET: (req) =>
      handle(async () => {
        const { cwd } = await requireProjectTarget(req);
        return NextResponse.json({ run: config.run.get(cwd) } satisfies RunRead<TSnapshot>);
      }, context),
    DELETE: (req) =>
      handle(async () => {
        const { cwd } = await requireProjectTarget(req);
        return NextResponse.json({ run: config.run.cancel(cwd) } satisfies RunRead<TSnapshot>);
      }, context),
  };
}
