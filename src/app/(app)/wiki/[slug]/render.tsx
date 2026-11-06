import { MDX_COMPONENTS } from "@/components/mdx";
import {
  compilePageWithComponents,
  type CompiledPage,
} from "@/lib/wiki/compile-core";

export type { CompiledPage } from "@/lib/wiki/compile-core";

/**
 * Compile an MDX page string into a renderable React tree plus typed
 * frontmatter. Throws on invalid frontmatter; this is the post-validation
 * gate from ADR-0007 (anything generated must pass this before the page is
 * accepted by the wiki).
 */
export async function compilePage(source: string): Promise<CompiledPage> {
  return compilePageWithComponents(source, MDX_COMPONENTS);
}
