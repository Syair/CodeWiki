import { ModelSetup } from "@/components/wiki/model-setup";
import { pinnedReaderPage, servedScope, type ReaderParams } from "../scope";

async function ModelSetupPage({ params }: { params: ReaderParams }) {
  if (!(await servedScope(params, { wikiUrl: "/wiki/models" }))) return null;
  return <ModelSetup />;
}

export default pinnedReaderPage(ModelSetupPage);
