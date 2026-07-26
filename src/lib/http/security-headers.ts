/**
 * The response headers every CodeWiki route carries, wired up by
 * `next.config.ts`'s `headers()` so pages, API routes, and static assets all get
 * them from one declaration.
 *
 * "It's only localhost" is the reason these were missing and not a reason to go
 * without them. A CodeWiki server is reachable by every page in the browser
 * that opened it: `http://127.0.0.1:3000` is an origin any tab can frame, any
 * script can point a `<base>` at, and any form can post to. The
 * request-origin guard (see `request-origin.ts`) covers the *request* side of
 * that; this covers the response side.
 *
 * Kept as data rather than inlined in next.config so the policy is testable and
 * so the one interesting decision in it — what the CSP does and does not allow
 * — sits next to its explanation.
 */

/**
 * The Content-Security-Policy directives, as `[name, ...values]` pairs.
 *
 * `dev` widens exactly two things for the dev server and nothing else:
 * Turbopack's HMR client evaluates code (`'unsafe-eval'`) and talks over a
 * websocket (`ws:`). A production bundle needs neither, so neither is granted.
 *
 * What the policy is actually buying, given `'unsafe-inline'` has to stay for
 * scripts (Next's hydration payload and the no-flash theme boot in RootLayout
 * are both inline, and a nonce would force every page dynamic):
 *   - no script from anywhere but this origin — a compromised CDN or an
 *     injected `<script src>` cannot execute;
 *   - no eval in production;
 *   - `frame-ancestors 'none'` — no other page can frame the reader and read or
 *     drive it;
 *   - `form-action 'self'` and `base-uri 'self'` — injected markup cannot
 *     redirect a submission or re-root every relative URL on the page;
 *   - `object-src 'none'` — no plugin content.
 *
 * `img-src` allows `data:` and `blob:` because Mermaid and the graph canvas
 * both produce images that way; `connect-src 'self'` covers the generation SSE
 * stream and every fetch the reader makes, all of which are same-origin.
 */
export function cspDirectives(dev: boolean): string[][] {
  return [
    ["default-src", "'self'"],
    ["script-src", "'self'", "'unsafe-inline'", ...(dev ? ["'unsafe-eval'"] : [])],
    ["style-src", "'self'", "'unsafe-inline'"],
    ["img-src", "'self'", "data:", "blob:"],
    ["font-src", "'self'", "data:"],
    ["connect-src", "'self'", ...(dev ? ["ws:", "wss:"] : [])],
    ["worker-src", "'self'", "blob:"],
    ["object-src", "'none'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
  ];
}

/** The CSP header value: directives joined the way the header wants them. */
export function contentSecurityPolicy(dev: boolean): string {
  return cspDirectives(dev)
    .map((directive) => directive.join(" "))
    .join("; ");
}

export type SecurityHeader = { key: string; value: string };

/**
 * Every security header, CSP included. Returned as Next's `{ key, value }`
 * shape so `next.config.ts` can hand it straight to a `headers()` entry.
 *
 * The non-CSP ones:
 *   - `X-Content-Type-Options: nosniff` — a wiki serves user-authored `.mdx`
 *     and agent-written JSON; content-type sniffing on those is how a text
 *     response becomes an executing one.
 *   - `Referrer-Policy: no-referrer` — a CodeWiki URL contains a page slug, and
 *     slugs are derived from a private codebase. It should not travel to
 *     anything the user clicks through to.
 *   - `X-Frame-Options: DENY` — the same thing `frame-ancestors` says, for
 *     anything that predates CSP.
 *   - `Permissions-Policy` — the reader needs no device capabilities at all, so
 *     it asks for none.
 *   - `Cross-Origin-Opener-Policy: same-origin` — a window this page opens (or
 *     that opened it) gets no scripting handle back.
 */
export function securityHeaders(dev: boolean): SecurityHeader[] {
  return [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(dev) },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "no-referrer" },
    { key: "X-Frame-Options", value: "DENY" },
    {
      key: "Permissions-Policy",
      value: [
        "camera=()",
        "microphone=()",
        "geolocation=()",
        "display-capture=()",
        "payment=()",
        "usb=()",
      ].join(", "),
    },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  ];
}
