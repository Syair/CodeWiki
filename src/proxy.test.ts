import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { config, proxy } from "./proxy";

function request(
  url: string,
  init: { method?: string; headers?: Record<string, string> } = {},
) {
  return new NextRequest(url, {
    ...init,
    headers: { host: new URL(url).host, ...init.headers },
  });
}

describe("localhost API proxy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows loopback reads and token-authenticated CLI writes", () => {
    vi.stubEnv("CODEWIKI_LOCAL_TOKEN", "process-secret");
    expect(proxy(request("http://localhost:3000/api/projects")).status).toBe(200);
    expect(
      proxy(
        request("http://127.0.0.1:3000/api/projects", {
          method: "POST",
          headers: { "x-codewiki-local-token": "process-secret" },
        }),
      ).status,
    ).toBe(200);
  });

  it("allows same-origin browser writes", () => {
    const response = proxy(
      request("http://localhost:3000/api/projects", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "sec-fetch-site": "same-origin",
        },
      }),
    );
    expect(response.status).toBe(200);
  });

  it("rejects cross-origin, cross-site, and unauthenticated CLI writes", () => {
    expect(
      proxy(
        request("http://localhost:3000/api/projects", {
          method: "POST",
          headers: { origin: "https://evil.example" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        request("http://localhost:3000/api/projects", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        request("http://localhost:3000/api/projects", {
          method: "POST",
        }),
      ).status,
    ).toBe(403);
  });

  it("protects credential mutations with the same same-origin boundary", () => {
    const url = "http://localhost:3000/api/agents/deepseek-credential";
    expect(
      proxy(
        request(url, {
          method: "PUT",
          headers: { origin: "https://evil.example" },
        }),
      ).status,
    ).toBe(403);
    expect(
      proxy(
        request(url, {
          method: "PUT",
          headers: { origin: "http://localhost:3000" },
        }),
      ).status,
    ).toBe(200);
  });

  it("rejects non-loopback hosts to block DNS rebinding", () => {
    expect(
      proxy(
        request("http://127.0.0.1:3000/api/projects", {
          headers: { host: "evil.example" },
        }),
      ).status,
    ).toBe(403);
  });
});

/**
 * A Workspace URL from before COD-301 lived under a project's reader. The
 * redirect reads no registry, so it holds for a project removed since.
 */
describe("legacy Workspace URLs", () => {
  const REMOVED_PROJECT = "01M7PK86KVDGX0ZMQ0XSJ84VEA";

  it.each([
    ["/wiki/workspace?w=w1", "/w/w1"],
    [`/p/${REMOVED_PROJECT}/wiki/workspace?w=w1`, "/w/w1"],
    [
      `/p/${REMOVED_PROJECT}/wiki/workspace/map?w=w1&m=${REMOVED_PROJECT}&f=01M7PK86KVDGX0ZMQ0XSJ84VEB`,
      `/w/w1/map?m=${REMOVED_PROJECT}&f=01M7PK86KVDGX0ZMQ0XSJ84VEB`,
    ],
    ["/wiki/workspace/map?w=w1&x=n8n%3Aorder-sync", "/w/w1/map?x=n8n%3Aorder-sync"],
    ["/wiki/workspace", "/workspaces"],
    // An id a URL parser would resolve as `..` or `.` stays in its own segment.
    ["/wiki/workspace?w=..", "/w/~.."],
    ["/wiki/workspace/map?w=..", "/w/~../map"],
    ["/wiki/workspace?w=.", "/w/~."],
  ])("redirects %s to %s for good", (from, to) => {
    const response = proxy(request(`http://localhost:3000${from}`));
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`http://localhost:3000${to}`);
  });

  it("matches both legacy trees and nothing else of the reader", () => {
    expect(config.matcher).toEqual(
      expect.arrayContaining(["/wiki/workspace/:path*", "/p/:projectId/wiki/workspace/:path*"]),
    );
    expect(proxy(request("http://localhost:3000/wiki/features")).status).toBe(200);
  });
});
