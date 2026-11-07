/**
 * Browser transport for Page generation (COD-195): the process-owned run at
 * `/api/generate/run`, which every generation surface starts — the two
 * modals, reformat, the Page graph's missing Page, and Selection→expand.
 *
 * A surface states its request with the Agent selection it shows; this module
 * encodes it into the wire body the route validates.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { GenRequest } from "./gen-events";
import type { GenRunSnapshot } from "./gen-run-snapshot";
import { createRunClient } from "@/lib/runs/run-client";

/** The whole client, for the shared lifecycle hook (`useProcessRun`). */
export const genRunClient = createRunClient<GenRunSnapshot, GenStart>(
  "/api/generate/run",
  genRequestBody,
);

/**
 * What a surface asks to generate: the request minus its Agent fields, plus
 * the selection it shows. The selection is the one the person saw when they
 * started, so a header change mid-run (or mid-batch) cannot re-point it.
 */
export type GenStart = Omit<GenRequest, "agentId" | "model" | "effort"> & {
  agent: AgentSelection;
};

function genRequestBody({ agent, ...request }: GenStart): GenRequest {
  return { ...request, ...agentSelectionBody(agent), agentId: agent.agentId };
}
