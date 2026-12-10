import { NextResponse, type NextRequest } from "next/server";
import { rejectUnsafeCrossOriginRequest } from "@/lib/http/request-origin";
import { legacyWorkspaceRedirect } from "@/lib/wiki/workspace/workspace-url";

export function proxy(request: NextRequest): Response {
  // Redirected here, before any layout runs: the `/p/<projectId>` reader
  // layout would otherwise answer for a project that may no longer be
  // registered, and a Workspace link must not depend on it.
  const moved = legacyWorkspaceRedirect(request.nextUrl);
  if (moved !== null) return NextResponse.redirect(new URL(moved, request.nextUrl), 308);
  return rejectUnsafeCrossOriginRequest(request) ?? NextResponse.next();
}

export const config = {
  // Proxy buffers request bodies. These two handlers guard and bound their own uploads.
  matcher: ["/api/:path((?!workspaces/impact(?:/detail)?/?$).*)?", "/wiki/workspace/:path*", "/p/:projectId/wiki/workspace/:path*"],
};
