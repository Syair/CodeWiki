import { describe, expect, it } from "vitest";
import { rejectUnsafeCrossOriginRequest } from "@/lib/http/request-origin";

function request(
  method: string,
  headers: Record<string, string> = {},
): Request {
  return new Request("http://localhost:3000/api/projects", {
    method,
    headers: { host: "localhost:3000", ...headers },
  });
}

describe("rejectUnsafeCrossOriginRequest", () => {
  it("allows safe methods without an Origin", () => {
    expect(rejectUnsafeCrossOriginRequest(request("GET"))).toBeNull();
  });

  it("allows an unsafe same-origin request", () => {
    expect(
      rejectUnsafeCrossOriginRequest(
        request("POST", { origin: "http://localhost:3000" }),
      ),
    ).toBeNull();
  });

  it("rejects a cross-origin text/plain POST", async () => {
    const response = rejectUnsafeCrossOriginRequest(
      request("POST", {
        origin: "https://attacker.example",
        "content-type": "text/plain",
      }),
    );

    expect(response?.status).toBe(403);
    expect(await response?.json()).toEqual({
      error: "Cross-origin request rejected",
    });
  });

  it("rejects an unsafe request with no Origin or local token", () => {
    expect(rejectUnsafeCrossOriginRequest(request("DELETE"))?.status).toBe(403);
  });

  it("allows an Origin-less local caller with the per-process token", () => {
    expect(
      rejectUnsafeCrossOriginRequest(
        // Spelled out: bin/select-target.mjs sends this header by name.
        request("PATCH", { "x-codewiki-local-token": "secret" }),
        "secret",
      ),
    ).toBeNull();
  });

  it("rejects non-loopback hosts even when Origin and Host match", () => {
    const external = new Request("http://codewiki.example/api/projects", {
      method: "POST",
      headers: {
        host: "codewiki.example",
        origin: "http://codewiki.example",
      },
    });
    expect(rejectUnsafeCrossOriginRequest(external)?.status).toBe(403);
  });
});
