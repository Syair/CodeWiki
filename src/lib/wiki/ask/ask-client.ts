/**
 * Browser transport for Ask: one stateless `POST /api/ask` per
 * turn, carrying the bounded transcript. The route cancels the Agent when the
 * request goes away, so aborting `signal` is what stops a turn.
 */

import type { AgentSelection } from "@/lib/agents/preferences";
import { postJson, type ActionResult } from "@/lib/http/action-result";
import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AskResponse } from "./ask";
import { parseAskTranscript, type AskTurn } from "./project-transcript";
import type {
  ProjectAskScope, WorkspaceAskRequest, WorkspaceAskResponse,
} from "./workspace-contract";

type AskQuestionInput = { question: string; agent: AgentSelection };
type ProjectQuestion = AskQuestionInput & { scope?: ProjectAskScope; transcript: AskTurn[] };
type WorkspaceQuestion = AskQuestionInput & Pick<WorkspaceAskRequest, "scope" | "transcript" | "context">;

export function askQuestion(
  input: ProjectQuestion,
  signal?: AbortSignal,
): Promise<ActionResult<AskResponse>>;
export function askQuestion(
  input: WorkspaceQuestion,
  signal?: AbortSignal,
): Promise<ActionResult<WorkspaceAskResponse>>;
export function askQuestion(
  input: ProjectQuestion | WorkspaceQuestion,
  signal?: AbortSignal,
): Promise<ActionResult<AskResponse | WorkspaceAskResponse>> {
  return postJson<AskResponse | WorkspaceAskResponse>(
    "/api/ask",
    {
      question: input.question,
      transcript: input.scope?.kind === "workspace" ? input.transcript : parseAskTranscript(input.transcript),
      ...(input.scope && { scope: input.scope }),
      ...("context" in input && input.context && { context: input.context }),
      ...agentSelectionBody(input.agent),
    },
    signal ? { signal } : {},
  );
}
