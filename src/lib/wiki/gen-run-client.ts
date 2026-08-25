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

const client = createRunClient<GenRunSnapshot, GenRequest>("/api/generate/run");

export const startGenRunRequest = client.start;
export const readGenRun = client.read;
export const cancelGenRunRequest = client.cancel;
