/**
 * Browser transport for the process-owned Categorization run
 * (`/api/categorize`, ADR-0032): the shared three-verb run client.
 */

import type { AgentSelectionBody } from "@/lib/agents/agents-client";
import type { CategorizeRunSnapshot } from "./categorize-run-store";
import { createRunClient } from "@/lib/runs/run-client";

export const categorizeRunClient = createRunClient<
  CategorizeRunSnapshot,
  AgentSelectionBody
>("/api/categorize");
