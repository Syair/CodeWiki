/**
 * Browser transport for the process-owned Categorization run
 * (`/api/categorize`): the shared three-verb run client.
 */

import { agentSelectionBody } from "@/lib/agents/agents-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import type { CategorizeRunSnapshot } from "./categorize-run-store";
import { createRunClient } from "@/lib/runs/run-client";

/** Started with the Maintenance selection the surface shows. */
export const categorizeRunClient = createRunClient<
  CategorizeRunSnapshot,
  AgentSelection
>("/api/categorize", agentSelectionBody);
