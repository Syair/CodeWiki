/** Server-side progress state machine for retained Page generation runs. */
import { appendBoundedStdout } from "@/lib/runs/bounded-stdout";
import { checkoutRefusalIn } from "@/lib/wiki/placement/checkout-refusal";
import { genErrorMessage, INITIAL_GEN_PROGRESS, type GenEvent, type GenPhase, type GenProgress } from "./gen-events";

/** Same retained log ceiling as Planning; measured in UTF-8 bytes. */
export const GEN_RUN_STDOUT_BYTES = 64 * 1024;

const RUN_PHASES: readonly GenPhase[] = [
  "spawning",
  "agent-running",
  "agent-exited",
  "extracting",
  "validating",
  "writing",
];

/**
 * Fold one GenEvent into the progress state. Pure; wire data is untrusted
 * (JSON off a stream), so an unknown phase or kind leaves the state unchanged
 * rather than corrupting it.
 */
export function reduceGenEvent(p: GenProgress, ev: GenEvent): GenProgress {
  switch (ev.kind) {
    case "timing":
      return { ...p, stdout: appendBoundedStdout(p.stdout, `\n[timing: ${ev.stage}${ev.attempt === undefined ? "" : ` attempt=${ev.attempt}`} ${ev.durationMs}ms]\n`, GEN_RUN_STDOUT_BYTES) };
    case "start":
      return {
        ...p,
        phase: "spawning",
        runAgent: {
          id: ev.agentId,
          model: ev.agentModel ?? null,
          effort: ev.agentEffort ?? null,
        },
      };
    case "phase":
      return RUN_PHASES.includes(ev.phase) ? { ...p, phase: ev.phase } : p;
    case "agent-stdout":
      return { ...p, stdout: appendBoundedStdout(p.stdout, ev.data, GEN_RUN_STDOUT_BYTES), phase: "agent-running" };
    case "agent-stderr":
      return { ...p, stdout: appendBoundedStdout(p.stdout, ev.data, GEN_RUN_STDOUT_BYTES) };
    case "validation-error":
      return {
        ...p,
        validationErrors: ev.errors,
        attempts: ev.attempt + 1,
        stdout: appendBoundedStdout(p.stdout, `\n--- retry ${ev.attempt + 1} ---\n`, GEN_RUN_STDOUT_BYTES),
      };
    case "cancelled":
      return INITIAL_GEN_PROGRESS;
    case "done":
      return {
        ...p,
        phase: "done",
        attempts: ev.attempts,
        result: {
          slug: ev.slug,
          url: ev.url,
          attempts: ev.attempts,
          autoFiledUnder: ev.autoFiledUnder ?? null,
        },
      };
    case "error":
      return {
        ...p,
        phase: "error",
        errorMessage: genErrorMessage(ev),
        validationErrors: ev.errors ?? p.validationErrors,
        // Wire data is untrusted (JSON off a stream), so the refusal is read
        // by the one decoder every surface reads one off the wire with.
        refusal: checkoutRefusalIn(ev),
      };
    default:
      return p;
  }
}
