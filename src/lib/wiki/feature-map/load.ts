/**
 * The read side of the Feature map. Every way a read can fail is its own
 * outcome, because the callers differ on them: "no Feature map" offers to
 * make one, and a map that is damaged or from a newer CodeWiki must be shown
 * as such and never overwritten. That is why this does not go through
 * `versionedArtifact`, whose failed read is a cache miss by design.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { zodIssueLines } from "@/lib/outcome";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { canReadVersion, upgradeToCurrent } from "./migrate";
import { NO_FEATURE_MAP, type FeatureMapRevision } from "./revision";
import { FEATURE_MAP_SCHEMA_VERSION, FeatureMapSchema, type FeatureMap } from "./schema";

/**
 * - `ok`: a valid map, every id and cross-reference already checked.
 *   `storedVersion` is the `schemaVersion` the file holds: when it is older
 *   than this build's, `map` is the file as the current version reads it, and
 *   the file itself is unchanged until the Map integrator next writes it;
 * - `corrupt`: not a Feature map of the supported version, with one line per
 *   thing that is wrong;
 * - `unsupported-version`: a map whose `schemaVersion` this build cannot read.
 *   Its content is not judged, since another version may shape it differently.
 */
export type FeatureMapParse =
  | { status: "ok"; map: FeatureMap; storedVersion: number }
  | { status: "corrupt"; problems: string[] }
  | { status: "unsupported-version"; found: number; supported: number };

/**
 * {@link FeatureMapParse}, plus the two outcomes only a disk read has:
 * `missing` when there is no file, and `unreadable` when there is one that
 * could not be read, with the system's reason.
 */
export type FeatureMapLoad = { path: string } & (
  | FeatureMapParse
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
);

/** The text of a `feature-map.json` as a Feature map, or what is wrong with it. */
export function parseFeatureMap(source: string): FeatureMapParse {
  let json: unknown;
  try {
    // A byte-order mark is what some editors prepend on save; it is not content.
    json = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch (err) {
    return { status: "corrupt", problems: [`not valid JSON: ${(err as Error).message}`] };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { status: "corrupt", problems: ["<root>: expected a JSON object"] };
  }

  // Before the schema: a file of another version need not fit this one's
  // shape, and reporting that as corruption would misstate what it is.
  const version: unknown = (json as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    const found = version === undefined ? "none" : JSON.stringify(version);
    return { status: "corrupt", problems: [`schemaVersion: expected a positive integer, found ${found}`] };
  }
  if (!canReadVersion(version)) {
    return { status: "unsupported-version", found: version, supported: FEATURE_MAP_SCHEMA_VERSION };
  }

  const parsed = FeatureMapSchema.safeParse(upgradeToCurrent(json as Record<string, unknown>, version));
  return parsed.success
    ? { status: "ok", map: parsed.data, storedVersion: version }
    : { status: "corrupt", problems: zodIssueLines(parsed.error) };
}

/** The revision of a `feature-map.json` with exactly this text. */
export function featureMapRevision(source: string): FeatureMapRevision {
  return `sha256:${createHash("sha256").update(source, "utf8").digest("hex").slice(0, 32)}`;
}

/**
 * A {@link FeatureMapLoad} with the revision of the bytes it was parsed from.
 * `revision` is null for a file that could not be read, since no content was
 * seen to name.
 */
export type FeatureMapRead = { load: FeatureMapLoad; revision: FeatureMapRevision | null };

/**
 * Read the Feature map and its revision from one read of the file, so the two
 * always describe the same bytes.
 */
export async function readFeatureMap(wikiDir: string): Promise<FeatureMapRead> {
  const path = featureMapPath(wikiDir);
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { load: { path, status: "missing" }, revision: NO_FEATURE_MAP }
      : { load: { path, status: "unreadable", reason: (err as Error).message }, revision: null };
  }
  return { load: { path, ...parseFeatureMap(source) }, revision: featureMapRevision(source) };
}

/** Read the Feature map of the wiki at `wikiDir`. Never writes, never repairs. */
export async function loadFeatureMap(wikiDir: string): Promise<FeatureMapLoad> {
  return (await readFeatureMap(wikiDir)).load;
}
