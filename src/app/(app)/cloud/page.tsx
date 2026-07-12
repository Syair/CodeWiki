import { CloudPanel } from "@/components/cloud/cloud-panel";
import { getCloudPublicConfig } from "@/lib/cloud/config";
import { effectiveWikiDir, getCurrentProject } from "@/lib/projects/registry";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";

export const dynamic = "force-dynamic";

export default async function CloudPage() {
  const config = getCloudPublicConfig();
  const project = await getCurrentProject();
  const pages = project
    ? await listPagesWithFrontmatter(effectiveWikiDir(project))
    : [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-muted/20 p-6">
      <div className="mx-auto max-w-4xl">
        <CloudPanel
          config={config}
          localProject={
            project
              ? {
                  name: project.name,
                  sourceRoot: project.path,
                  wikiDir: effectiveWikiDir(project),
                  cloudProjectId: project.cloudProjectId ?? null,
                  pages: pages.map(({ slug, title }) => ({ slug, title })),
                }
              : null
          }
        />
      </div>
    </div>
  );
}
