import { cache } from "react";
import { readFeatureMap, featureMapRevision, parseFeatureMap, type FeatureMapLoad } from "@/lib/wiki/feature-map/load";
import type { PageSearchParams } from "@/lib/wiki/page/page-url";
import { checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { assertImpactDirectory, readExact, readImpactDirectory } from "@/lib/wiki/workspace-impact/snapshot";
import { featureMapPath } from "@/lib/wiki/store/layout";

export const loadCheckedFeatureMap = cache(async (
  wikiDir: string, cwd: string, projectId: string | null, checkout: PageSearchParams[string],
): Promise<(FeatureMapLoad & { revision?: string | null }) | "checkout-changed"> => {
  if (checkout === undefined) {
    const { load, revision } = await readFeatureMap(wikiDir);
    return { ...load, revision };
  }
  if (typeof checkout !== "string" || !projectId) return "checkout-changed";
  const signal = new AbortController().signal;
  const [source, wiki] = await Promise.all([readImpactDirectory(cwd, signal), readImpactDirectory(wikiDir, signal)]);
  if (!source || !wiki || checkoutToken(projectId, source, wiki) !== checkout) return "checkout-changed";
  const wikiPin = { ...wiki, registeredPath: wikiDir };
  const path = featureMapPath(wikiDir);
  const [read] = await Promise.allSettled([readExact(wiki.path, featureMapPath(""), Infinity, signal, wikiPin)]);
  try {
    await Promise.all([
      assertImpactDirectory({ ...source, registeredPath: cwd }, signal),
      assertImpactDirectory(wikiPin, signal),
    ]);
  } catch {
    return "checkout-changed";
  }
  if (read.status === "rejected") return "checkout-changed";
  const file = read.value;
  if (file.kind === "missing") return { path, status: "missing" };
  if (file.kind !== "ok") return "checkout-changed";
  return { path, ...parseFeatureMap(file.text), revision: featureMapRevision(file.text) };
});
