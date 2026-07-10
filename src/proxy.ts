import { NextResponse, type NextRequest } from "next/server";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function forbidden(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 403 });
}

/**
 * CodeWiki exposes filesystem and process operations through a localhost API.
 * Binding to loopback prevents network access, but does not by itself stop a
 * hostile website from targeting that API or using DNS rebinding. Enforce the
 * loopback Host on every API request and same-origin browser metadata on every
 * state-changing request. Non-browser clients (the local CLI shim) omit Origin
 * and Sec-Fetch-Site and remain supported.
 */
export function proxy(request: NextRequest): NextResponse {
  const host = request.headers.get("host");
  let hostname: string;
  try {
    // URL parsing handles ports and bracketed IPv6 without ambiguous string
    // splitting. Read the raw Host header: standalone Next normalizes nextUrl
    // to its configured hostname, which would hide a DNS-rebinding Host.
    hostname = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return forbidden("Invalid request host");
  }
  if (!host || !LOOPBACK_HOSTS.has(hostname)) {
    return forbidden("CodeWiki API is available only through localhost");
  }

  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return NextResponse.next();
  }

  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return forbidden("Cross-site requests are not allowed");
  }

  const origin = request.headers.get("origin");
  if (origin !== null) {
    try {
      const expectedOrigin = `${request.nextUrl.protocol}//${host}`;
      if (new URL(origin).origin !== expectedOrigin) {
        return forbidden("Cross-origin requests are not allowed");
      }
    } catch {
      return forbidden("Invalid request origin");
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
