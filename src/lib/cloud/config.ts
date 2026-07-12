import type { CloudPublicConfig } from "./contracts";

/** Runtime public configuration; no privileged Cloud credential is accepted. */
export function getCloudPublicConfig(
  env: Record<string, string | undefined> = process.env,
): CloudPublicConfig | null {
  const url = env.CODEWIKI_CLOUD_URL?.trim().replace(/\/$/, "");
  const publishableKey = env.CODEWIKI_CLOUD_PUBLISHABLE_KEY?.trim();
  if (!url || !publishableKey) return null;
  if (!/^https?:\/\//.test(url)) return null;
  return { url, publishableKey };
}
