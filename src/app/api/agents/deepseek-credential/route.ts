import { invalidateAgentCache } from "@/lib/agents/detect-cache";
import { credentialRoute } from "@/app/api/credential-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A changed key changes which API Agents are available, so detection re-probes. */
export const { PUT, DELETE } = credentialRoute("deepseek", { onChange: invalidateAgentCache });
