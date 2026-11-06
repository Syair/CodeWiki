import { GenerateBodySchema, resolveGeneration } from "@/app/api/generate/target";
import { runRoute } from "@/app/api/run-route";
import { cancelGenRun, getGenRun, startGenRun } from "@/lib/wiki/generation/gen-run";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Start a generation the browser can walk away from (COD-195). The run's abort
 * signal belongs to the store rather than to this request, so returning here
 * does not stop the agent; `DELETE` is what does.
 */
export const { POST, GET, DELETE } = runRoute({
  run: { start: startGenRun, get: getGenRun, cancel: cancelGenRun },
  name: "A page generation run",
  body: GenerateBodySchema,
  input: resolveGeneration,
});
