import { credentialRoute } from "@/app/api/credential-route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const { PUT, DELETE } = credentialRoute("typesafe");
