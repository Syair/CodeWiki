/**
 * Browser transport for the **Source window** (`/api/source`): the bounded
 * slice of current source a Reference points at.
 */

import { fetchJson, type ActionResult } from "@/lib/http/action-result";
import type { SourceWireResponse } from "./wire";

export function readSourceWindow(input: {
  path: string;
  /** The Page the Reference is cited from, for the "also cited by" links. */
  from: string;
  symbol?: string;
  lines?: readonly [number, number];
}): Promise<ActionResult<SourceWireResponse>> {
  const params = new URLSearchParams({ path: input.path, from: input.from });
  if (input.symbol) params.set("symbol", input.symbol);
  if (input.lines) params.set("lines", `${input.lines[0]}-${input.lines[1]}`);
  return fetchJson<SourceWireResponse>(`/api/source?${params.toString()}`);
}
