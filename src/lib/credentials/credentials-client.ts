/**
 * Browser transport for one provider's stored API key (ADR-0042/0054): the
 * same PUT/DELETE pair whichever consumer — an API Agent or a decision
 * provider — owns the route it is mounted under.
 */

import { deleteJson, fetchJson, type ActionResult } from "@/lib/http/action-result";

/** Saving or removing one provider's stored API key. */
export type CredentialClient = {
  save(apiKey: string): Promise<ActionResult<unknown>>;
  remove(): Promise<ActionResult<unknown>>;
};

export function credentialClient(endpoint: string): CredentialClient {
  return {
    save: (apiKey) => fetchJson(endpoint, { method: "PUT", body: { apiKey } }),
    remove: () => deleteJson(endpoint),
  };
}
