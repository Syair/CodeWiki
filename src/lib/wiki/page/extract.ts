import { extractFencedBlock } from "@/lib/agents/output-contract";
import { CODEWIKI_PAGE_COMPLETE } from "./page-completeness";

type ExtractedMdx = {
  /** Best-effort payload, retained even when the completion marker is absent. */
  source: string | null;
  /** True only when the exact marker is the final non-whitespace output line. */
  complete: boolean;
};

/**
 * The MDX page body out of a per-page Generate run: a ```mdx / ```markdown /
 * ```md fence, a lone bare fence, or raw output that opens with the YAML
 * frontmatter delimiter. The transport marker is stripped before extraction.
 */
export function extractMdx(stdout: string): ExtractedMdx {
  const trimmed = stdout.trimEnd();
  const marker = new RegExp(`(?:^|\\r?\\n)${CODEWIKI_PAGE_COMPLETE}$`);
  const match = marker.exec(trimmed);
  const complete = match !== null;
  const payloadOutput = complete ? trimmed.slice(0, match.index).trimEnd() : stdout;
  const source = extractFencedBlock(payloadOutput, {
    labels: ["mdx", "markdown", "md"],
    looksLikePayload: (body) => body.startsWith("---"),
    looksLikeRaw: (t) => t.startsWith("---\n") || t.startsWith("---\r\n"),
    preferWholeDocumentEnvelope: true,
  });
  return { source, complete };
}
