/**
 * Browser transport for decision acceleration settings (ADR-0054):
 * `/api/decisions` and each decision provider's credential route.
 */

import {
  fetchJson,
  getJson,
  type ActionResult,
} from "@/lib/http/action-result";
import { credentialClient, type CredentialClient } from "@/lib/credentials/credentials-client";
import type { DecisionSettings } from "./settings";
import type { DecisionSetupView } from "./store";

const DECISIONS = "/api/decisions";

export function readDecisionSetup(
  signal?: AbortSignal,
): Promise<ActionResult<DecisionSetupView>> {
  return getJson<DecisionSetupView>(DECISIONS, signal ? { signal } : {});
}

export function saveDecisionSettings(
  settings: DecisionSettings,
): Promise<ActionResult<{ settings: DecisionSettings }>> {
  return fetchJson<{ settings: DecisionSettings }>(DECISIONS, {
    method: "PUT",
    body: settings,
  });
}

/** The stored key of a decision provider. */
export function decisionCredentialClient(providerId: string): CredentialClient {
  return credentialClient(`${DECISIONS}/${providerId}-credential`);
}
