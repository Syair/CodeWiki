import { compileMDX } from "next-mdx-remote/rsc";
import { MDX_COMPONENTS } from "@/components/mdx";
import { FrontmatterSchema, type Frontmatter } from "./schema";

export type CompiledPage = {
  /** Server-component rendered MDX body. */
  content: React.ReactNode;
  /** Validated, typed frontmatter. */
  frontmatter: Frontmatter;
};

/**
 * Compile an MDX page string into a renderable React tree plus typed
 * frontmatter. Throws on invalid frontmatter; this is the post-validation
 * gate from ADR-0007 (anything generated must pass this before the page is
 * accepted by the wiki).
 */
export async function compilePage(source: string): Promise<CompiledPage> {
  const { content, frontmatter } = await compileMDX<Record<string, unknown>>({
    source,
    components: MDX_COMPONENTS,
    options: {
      parseFrontmatter: true,
      mdxOptions: {
        // GFM (tables, strikethrough, task lists, GitHub-style alerts) is
        // available out of the box via remark-gfm if we add it later; for now
        // the locked component vocabulary handles callouts via <Note>.
      },
    },
  });

  const parsed = FrontmatterSchema.safeParse(frontmatter);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid page frontmatter — ${issues}`);
  }

  return { content, frontmatter: parsed.data };
}
