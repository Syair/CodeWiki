// Crockford base32, 26 characters, excluding I, L, O, and U.
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

declare const mintedIdKind: unique symbol;

/**
 * An id CodeWiki minted for one kind of thing. Every kind shares one encoder
 * and one format, so the brand is all that keeps an id of one kind out of a
 * parameter that means another.
 */
export type MintedId<Kind extends string> = string & { readonly [mintedIdKind]: Kind };

export type PageId = MintedId<"page">;

/**
 * The format every minted id shares, whatever it names. Pure, so it is safe in
 * both browser navigation and Node write paths.
 */
export function hasMintedIdFormat(value: string): boolean {
  return ID_RE.test(value);
}

export function isValidPageId(value: string): value is PageId {
  return hasMintedIdFormat(value);
}

const STATE_CHART_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The format of an id an author writes in a State chart: the chart id and
 * each state and transition id. Lowercase words joined by hyphens, so one can
 * sit in a URL or a DOM id unescaped. The model, a Feature map's link to a
 * chart and the reader URL all ask here, so a chart id one of them accepts is
 * one the other two can name.
 */
export function hasStateChartIdFormat(value: string): boolean {
  return STATE_CHART_ID_RE.test(value);
}
