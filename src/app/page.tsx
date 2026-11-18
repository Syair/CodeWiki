import { redirect } from "next/navigation";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";
import { scopedWikiUrl } from "@/lib/wiki/placement/reader-url";
import { resolveReaderScope } from "@/lib/wiki/workspace/reader-scope";

export const dynamic = "force-dynamic";

/**
 * `/` names no project, so it opens the default one (the registry's current
 * selection): at its canonical URL when its wiki has a Project id, and in the
 * legacy tree when it has none.
 */
export default async function Home() {
  const scope = await resolveReaderScope(undefined);
  redirect(scopedWikiUrl(scope.kind === "moved" ? scope.projectId : null, PROJECT_HOME_URL));
}
