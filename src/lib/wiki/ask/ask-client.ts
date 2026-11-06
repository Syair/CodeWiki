/**
 * Browser transport for Ask (ADR-0052): one stateless `POST /api/ask` per
 * turn, carrying the bounded transcript. The route cancels the Agent when the
 * request goes away, so aborting `signal` is what stops a turn.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AskAnswer, AskTurn } from "./ask";

/** The wire shape of a successful `POST /api/ask`. */
export type AskResponse = AskAnswer & {
  agent: { id: string; model: string };
};

export function askQuestion(
  input: {
    question: string;
    transcript: AskTurn[];
    agent: Partial<AgentSelection>;
  },
  signal?: AbortSignal,
): Promise<ActionResult<AskResponse>> {
  return postJson<AskResponse>(
    "/api/ask",
    {
      question: input.question,
      transcript: input.transcript,
      ...agentSelectionBody(input.agent),
    },
    signal ? { signal } : {},
  );
}
