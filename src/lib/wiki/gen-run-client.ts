/**
 * Browser transport for process-owned generation runs (COD-195).
 *
 * The verbs come from `run-client`; this module only names the endpoint and
 * the types that travel over it.
 */

import type { GenRequest } from "./gen-events";
import type { GenRunSnapshot } from "./gen-run-snapshot";
import { createRunClient, isRunTransportError } from "./run-client";

export type { RunTransportError as GenRunTransportError } from "./run-client";
export { isRunTransportError as isGenRunTransportError };

/** The whole client, for the shared lifecycle hook (`useProcessRun`). */
export const genRunClient = createRunClient<GenRunSnapshot, GenRequest>(
  "/api/generate/run",
);

export const startGenRunRequest = genRunClient.start;
export const readGenRun = genRunClient.read;
export const cancelGenRunRequest = genRunClient.cancel;
