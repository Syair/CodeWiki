/**
 * The revision of a Feature map: a name for the exact bytes of the file, so a
 * writer or a reviewer can say which map it worked from.
 *
 * Derived from the content (`featureMapRevision` in `load.ts`) and stored
 * nowhere. A field in the file would be a second thing to keep true, and a
 * hand edit that forgot it would pass for the map a reviewer approved. Two
 * files with the same bytes are the same map.
 *
 * Free of Node imports, so a client component can import it.
 */

/** `none` for a wiki with no Feature map, else `sha256:` and 32 hex digits. */
export type FeatureMapRevision = string;

/** The revision of a wiki that holds no Feature map yet: a first write starts from it. */
export const NO_FEATURE_MAP: FeatureMapRevision = "none";
