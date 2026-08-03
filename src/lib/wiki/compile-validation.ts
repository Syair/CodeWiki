import { checkPageRenderability } from "./renderability";

/**
 * Backward-compatible name for callers that only need a throwing acceptance
 * gate. New code should use `checkPageRenderability` to retain structured
 * Mermaid parser errors for repair prompts and API responses.
 */
export async function validatePageCompiles(source: string): Promise<void> {
  const result = await checkPageRenderability(source);
  if (!result.ok) throw new Error(result.errors.join("\n"));
}
