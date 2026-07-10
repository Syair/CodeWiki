import { compileMDX } from "next-mdx-remote/rsc";
import remarkGfm from "remark-gfm";
import type { ComponentType, ReactNode } from "react";
import { FrontmatterSchema, type Frontmatter } from "./schema";

export type CompiledPage = {
  content: ReactNode;
  frontmatter: Frontmatter;
};

/** Compile with a caller-provided vocabulary so headless validation can use
 * lightweight stubs while the reader supplies the real UI components. */
export async function compilePageWithComponents(
  source: string,
  components: Record<string, ComponentType<Record<string, unknown>>>,
): Promise<CompiledPage> {
  const { content, frontmatter } = await compileMDX<Record<string, unknown>>({
    source,
    components,
    options: {
      parseFrontmatter: true,
      blockJS: false,
      blockDangerousJS: true,
      mdxOptions: { remarkPlugins: [remarkGfm] },
    },
  });

  const parsed = FrontmatterSchema.safeParse(frontmatter);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid page frontmatter — ${issues}`);
  }

  return { content, frontmatter: parsed.data };
}
