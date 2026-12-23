import { ModelSetup } from "@/components/wiki/model-setup";
import { setupReturn } from "@/lib/wiki/placement/setup-return";

// Model preferences belong to the browser. A Workspace can configure them
// even when the machine has no default project or an ambiguous shared id.
export const dynamic = "force-dynamic";
export const metadata = { title: "Model setup" };

export default async function WorkspaceModelSetup({ searchParams }: {
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) {
  return <ModelSetup returnTo={setupReturn((await searchParams).returnTo)} />;
}
