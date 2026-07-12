import { HostedPrivatePage } from "@/components/cloud/hosted-private-page";
import { getCloudPublicConfig } from "@/lib/cloud/config";

export const dynamic = "force-dynamic";

export default async function HostedPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; slug: string }>;
  searchParams: Promise<{ snapshot?: string }>;
}) {
  const [{ projectId, slug: pageKey }, query, config] = await Promise.all([
    params,
    searchParams,
    Promise.resolve(getCloudPublicConfig()),
  ]);
  return (
    <main className="min-h-screen bg-muted/20 px-6 py-10">
      <HostedPrivatePage
        config={config}
        cloudProjectId={projectId}
        pageKey={pageKey}
        snapshotId={query.snapshot}
      />
    </main>
  );
}
