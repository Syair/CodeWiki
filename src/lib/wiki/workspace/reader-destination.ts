import { parseReaderUrl, splitProjectPath } from "@/lib/wiki/placement/reader-url";
import { isValidSlug } from "@/lib/wiki/store/read";
import { ASK_CHECKOUT_PARAM } from "./checkout-token";
import type { WorkspaceAskCitation } from "./workspace-url";

/** Validate the exact project path before adding the checkout the reader will recheck.
 * Only Search can target legacy slugs, headings or a State chart. */
export function readerDestination(hit: WorkspaceAskCitation, source: "citation" | "search"): URL | null {
  const raw = hit.url;
  if (!raw.startsWith("/p/") || /[\\\r\n\t#]/.test(raw)) return null;
  if (source === "citation" && raw.includes("?")) return null;
  // URL parsing silently removes dot segments, including their encoded spellings.
  if (/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(raw.split("?", 1)[0]!)) return null;
  const url = new URL(raw, "http://reader.local");
  const { projectId, wikiPath } = splitProjectPath(url.pathname);
  if (!projectId || projectId !== hit.projectId) return null;
  const parsed = parseReaderUrl(url.pathname, url.searchParams);
  if (parsed.kind === "canonical") {
    const kind = parsed.target.kind;
    if (kind !== "page" && kind !== "feature" && !(source === "search" && kind === "state-chart")) return null;
  } else {
    const slug = wikiPath.match(/^\/wiki\/([^/]+)$/)?.[1];
    if (source !== "search" || !slug || !isValidSlug(slug)) return null;
  }
  for (const key of url.searchParams.keys()) {
    if (!["h", "state", "transition"].includes(key)) return null;
  }
  url.searchParams.set(ASK_CHECKOUT_PARAM, hit.checkout);
  return url;
}
