/**
 * Reading a Feature map of an older `schemaVersion`.
 *
 * A read upgrades the parsed JSON in memory and leaves the file alone, so an
 * older map stays readable after an upgrade of CodeWiki and its bytes stay
 * what a person or an older build wrote. The file changes version only when
 * the Map integrator next writes it, which is an explicit act with a reviewer.
 *
 * Each step takes the JSON of one version to the next and judges nothing: the
 * current schema validates the result, so a file that was wrong in its own
 * version is still reported, by the path it has in the file.
 */

import { FEATURE_MAP_SCHEMA_VERSION } from "./schema";

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Why a version 1 capture is not carried: no build of that version could take one. */
export const V1_CAPTURE_REASON =
  "Recorded by hand in a version 1 Feature map. CodeWiki has not captured it.";

/**
 * Version 1 had no writer, so a `captured` entry in one was typed by hand:
 * a hash CodeWiki never took, with no record of when. Version 2 keeps the
 * Reference and says the evidence is not captured, with that reason. A key
 * version 1 did not have and the file holds anyway is reported, since the
 * step adds its own after the file's.
 */
function fromVersion1(map: Json): Json {
  const { features } = map;
  return {
    ...map,
    schemaVersion: 2,
    // Version 1 could not retire a Feature, so there are none to carry.
    retiredFeatures: [],
    features: Array.isArray(features)
      ? features.map((feature) => {
          if (!isObject(feature) || !Array.isArray(feature.evidence)) return feature;
          return {
            ...feature,
            evidence: feature.evidence.map((entry) =>
              isObject(entry) && isObject(entry.capture) && entry.capture.state === "captured"
                ? { ...entry, capture: { state: "uncaptured", reason: V1_CAPTURE_REASON } }
                : entry,
            ),
          };
        })
      : features,
  };
}

/**
 * Version 3 adds only `handsOverTo`, which a Feature may leave out when it
 * hands over to nothing: a version 2 map is a version 3 map as it stands.
 */
function fromVersion2(map: Json): Json {
  return { ...map, schemaVersion: 3 };
}

/** One step per older version, keyed by the version it reads. */
const STEPS: Readonly<Record<number, (map: Json) => Json>> = {
  1: fromVersion1,
  2: fromVersion2,
  // Maps before version 4 have no review history. Reading retains every open question.
  3: (map) => ({ ...map, schemaVersion: 4 }),
};

/** Whether this build can read a map stored at `version`. */
export function canReadVersion(version: number): boolean {
  if (version === FEATURE_MAP_SCHEMA_VERSION) return true;
  for (let at = version; at < FEATURE_MAP_SCHEMA_VERSION; at++) {
    if (!STEPS[at]) return false;
  }
  return version < FEATURE_MAP_SCHEMA_VERSION;
}

/**
 * The JSON of a map stored at `version`, as the current version shapes it.
 * Call only for a version {@link canReadVersion} accepts.
 */
export function upgradeToCurrent(map: Json, version: number): Json {
  let upgraded = map;
  for (let at = version; at < FEATURE_MAP_SCHEMA_VERSION; at++) upgraded = STEPS[at](upgraded);
  return upgraded;
}
