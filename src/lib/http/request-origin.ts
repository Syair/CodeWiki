import { timingSafeEqual } from "node:crypto";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
export const LOCAL_TOKEN_HEADER = "x-codewiki-local-token";

function forbidden(): Response {
  return Response.json(
    { error: "Cross-origin request rejected" },
    { status: 403 },
  );
}

function isLoopbackHost(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function tokensMatch(actual: string | null, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

/**
 * Reject unsafe requests unless they come from the same loopback origin or
 * carry the per-process token advertised by the packaged CLI.
 *
 * Browsers always have an Origin boundary. Non-browser callers intentionally
 * omit Origin and must prove they discovered this exact CodeWiki process.
 */
export function rejectUnsafeCrossOriginRequest(
  request: Request,
  localToken = process.env.CODEWIKI_LOCAL_TOKEN,
): Response | null {
  const host = request.headers.get("host");
  if (!host || !isLoopbackHost(host)) return forbidden();

  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;

  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.host === host
      ) {
        return null;
      }
    } catch {
      // Malformed and opaque origins are rejected below.
    }
    return forbidden();
  }

  return tokensMatch(request.headers.get(LOCAL_TOKEN_HEADER), localToken)
    ? null
    : forbidden();
}
