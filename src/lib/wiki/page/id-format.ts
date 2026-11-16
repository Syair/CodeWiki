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
