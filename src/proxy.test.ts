import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "./proxy";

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
  it("allows loopback reads and non-browser CLI writes", () => {
    expect(proxy(request("http://localhost:3000/api/projects")).status).toBe(200);
    expect(
      proxy(request("http://127.0.0.1:3000/api/projects", { method: "POST" }))
        .status,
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

  it("rejects cross-origin and cross-site writes", () => {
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
