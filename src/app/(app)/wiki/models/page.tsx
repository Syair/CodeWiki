import { ModelSetup } from "@/components/wiki/model-setup";
import { setupReturn } from "@/lib/wiki/placement/setup-return";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

export const dynamic = "force-dynamic";
export const metadata = { title: "Model setup" };

async function ModelSetupPage({ params, searchParams }: {
  params: ReaderParams;
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  const query = await searchParams;
  if (!(await servedScope(params, { wikiUrl: "/wiki/models", searchParams: query }))) return null;
  return <ModelSetup returnTo={setupReturn(query.returnTo)} />;
}

export default pinnedReaderPage(ModelSetupPage);
