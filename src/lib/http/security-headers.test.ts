import { describe, expect, it } from "vitest";
import {
  contentSecurityPolicy,
  cspDirectives,
  securityHeaders,
} from "./security-headers";

/** The values for one CSP directive, or undefined if it isn't in the policy. */
function directive(dev: boolean, name: string): string[] | undefined {
  return cspDirectives(dev).find(([key]) => key === name)?.slice(1);
}

describe("content security policy", () => {
  it("only ever executes script from this origin", () => {
    // 'unsafe-inline' has to stay (Next's hydration payload and the no-flash
    // theme boot are both inline), so "no remote script" is the guarantee the
    // policy actually carries. A host or wildcard appearing here would give it
    // away silently.
    for (const dev of [true, false]) {
      const script = directive(dev, "script-src") ?? [];
      expect(script).toContain("'self'");
      expect(script.filter((v) => !v.startsWith("'"))).toEqual([]);
    }
  });

  it("grants eval and websockets to the dev server only", () => {
    // Turbopack's HMR client needs both; a production bundle needs neither.
    expect(directive(true, "script-src")).toContain("'unsafe-eval'");
    expect(directive(false, "script-src")).not.toContain("'unsafe-eval'");
    expect(directive(true, "connect-src")).toContain("ws:");
    expect(directive(false, "connect-src")).toEqual(["'self'"]);
  });

  it("refuses framing, plugins, base rewriting and off-site form posts", () => {
    // These are the directives that hold regardless of 'unsafe-inline', so they
    // are the ones worth pinning: any page in the browser can reach a localhost
    // origin, and these are what stop it doing anything with it.
    expect(directive(false, "frame-ancestors")).toEqual(["'none'"]);
    expect(directive(false, "object-src")).toEqual(["'none'"]);
    expect(directive(false, "base-uri")).toEqual(["'self'"]);
    expect(directive(false, "form-action")).toEqual(["'self'"]);
  });

  it("serializes as a header value", () => {
    const value = contentSecurityPolicy(false);
    expect(value).toContain("default-src 'self'");
    expect(value.split("; ")).toHaveLength(cspDirectives(false).length);
  });
});

describe("securityHeaders", () => {
  it("carries every header the response side needs", () => {
    const keys = securityHeaders(false).map((h) => h.key);
    expect(keys).toEqual([
      "Content-Security-Policy",
      "X-Content-Type-Options",
      "Referrer-Policy",
      "X-Frame-Options",
      "Permissions-Policy",
      "Cross-Origin-Opener-Policy",
    ]);
  });

  it("does not leak a wiki slug through the Referer of an outbound click", () => {
    // Slugs are derived from a private codebase, so they must not travel.
    const referrer = securityHeaders(false).find((h) => h.key === "Referrer-Policy");
    expect(referrer?.value).toBe("no-referrer");
  });
});
