import { splitProjectPath } from "./reader-url";

/** Only a reader or Workspace task can be a return destination. */
export function setupReturn(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096 || !/^\/(?!\/)/.test(value) || /[\\\r\n\t]/.test(value)) return null;
  const url = new URL(value, "http://reader.local");
  if (url.origin !== "http://reader.local") return null;
  const { wikiPath } = splitProjectPath(url.pathname);
  if (!/^\/(?:wiki(?:\/|$)|w\/|workspaces$)/.test(wikiPath) || /^\/wiki\/models\/?$/.test(wikiPath)) return null;
  return url.pathname + url.search + url.hash;
}
