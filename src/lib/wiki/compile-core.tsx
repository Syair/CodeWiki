import { compileMDX } from "next-mdx-remote/rsc";
import remarkGfm from "remark-gfm";
import type { ReactNode } from "react";
import { requoteFrontmatter } from "@/lib/wiki/page/frontmatter";
import { FrontmatterSchema, type Frontmatter } from "./schema";

type MdxNode = {
  type?: string;
  name?: unknown;
  value?: unknown;
  children?: MdxNode[];
  position?: { start?: { line?: number } };
};

/**
 * A Page is prose plus the locked component vocabulary, not an arbitrary JS
 * module. Expression-valued component attributes remain supported (Mermaid
 * templates, Citation line arrays, Screenshot annotations), but a bare
 * expression in prose is almost always an unescaped literal such as `{n}`.
 * It otherwise compiles successfully and throws only when React renders it.
 */
function rejectBareMdxExpressions() {
  return (tree: MdxNode): void => {
    const visit = (node: MdxNode, parent?: MdxNode): void => {
      const isExpression =
        node.type === "mdxTextExpression" ||
        node.type === "mdxFlowExpression";
      const isCodeEmbedChild =
        (parent?.type === "mdxJsxFlowElement" ||
          parent?.type === "mdxJsxTextElement") &&
        parent.name === "CodeEmbed";

      if (isExpression && !isCodeEmbedChild) {
        const expression =
          typeof node.value === "string" ? `{${node.value}}` : "an expression";
        const line = node.position?.start?.line;
        throw new Error(
          `Bare JavaScript expressions are not allowed in page content${line ? ` (line ${line})` : ""}: ${expression}. ` +
            "Use inline code or HTML entities such as &#123;n&#125; for literal braces.",
        );
      }
      for (const child of node.children ?? []) visit(child, node);
    };
    visit(tree);
  };
}

type MdxComponentMap = NonNullable<Parameters<typeof compileMDX>[0]["components"]>;

export type CompiledPage = {
  content: ReactNode;
  frontmatter: Frontmatter;
};

/** Compile with a caller-provided vocabulary so headless validation can use
 * lightweight stubs while the reader supplies the real UI components. Each
 * component's own prop type is the caller's to check (`MDX_COMPONENTS`): MDX
 * passes whatever the file authored. */
export async function compilePageWithComponents(
  source: string,
  components: MdxComponentMap,
): Promise<CompiledPage> {
  const { content, frontmatter } = await compileMDX<Record<string, unknown>>({
    // Its own YAML parse reads the frontmatter, so it is requoted first as
    // every other read requotes it: a sha YAML would take for a number must
    // reach the schema as the string it is, here as on get_page and drift.
    source: requoteFrontmatter(source),
    components,
    options: {
      parseFrontmatter: true,
      blockJS: false,
      blockDangerousJS: true,
      mdxOptions: { remarkPlugins: [remarkGfm, rejectBareMdxExpressions] },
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
