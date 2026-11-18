import { ModelSetup } from "@/components/wiki/model-setup";
import { servedScope, type ReaderParams } from "../scope";

export default async function ModelSetupPage({ params }: { params: ReaderParams }) {
  if (!(await servedScope(params, { wikiUrl: "/wiki/models" }))) return null;
  return <ModelSetup />;
}
