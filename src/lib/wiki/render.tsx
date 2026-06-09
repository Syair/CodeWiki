import { compileMDX } from "next-mdx-remote/rsc";
import remarkGfm from "remark-gfm";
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
        // GFM gives generated pages tables, strikethrough, and task lists —
        // agents emit pipe tables constantly and they must not render as
        // raw text. Callouts stay with <Note> from the locked vocabulary.
        remarkPlugins: [remarkGfm],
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
