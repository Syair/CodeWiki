/**
 * A Page accepted by Publication for a test to land: a fresh generated create
 * of `title`, anchored on a fake clone whose HEAD sits on origin/main, so no
 * test has to hand-assemble a PreparedPage (it cannot: only Publication
 * mints one).
 */
import { joinPage } from "@/lib/wiki/page/frontmatter";
import { prepare, type PreparedPage } from "@/lib/wiki/publication/publication";
import { newPageId } from "@/lib/wiki/page/id";
import { stampingGit } from "./stamping-git";

export async function preparedCreate(input: {
  cwd: string;
  wikiDir: string;
  title: string;
  body?: string;
  id?: string;
  /** Batch siblings a CrossLink may name before they land. */
  knownPageTitles?: string[];
}): Promise<PreparedPage> {
  const result = await prepare({
    intent: {
      kind: "generate",
      identity: {
        id: input.id ?? newPageId(),
        provenance: "outline",
        parent: null,
        role: null,
        generatedBy: { agent_id: "fake", version: "1.0" },
      },
    },
    source: joinPage(
      { title: input.title, type: "module", references: [] },
      `${input.body ?? `${input.title} in prose.`}\n`,
    ),
    prior: null,
    cwd: input.cwd,
    wikiDir: input.wikiDir,
    git: stampingGit({ cwd: input.cwd }).git,
    authority: "human",
    knownPageTitles: input.knownPageTitles,
  });
  if (!result.ok) throw new Error(`preparedCreate: ${result.errors.join("; ")}`);
  return result.page;
}
