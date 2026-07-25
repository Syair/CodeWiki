import { NextResponse, type NextRequest } from "next/server";
import { rejectUnsafeCrossOriginRequest } from "@/lib/http/request-origin";

export function proxy(request: NextRequest): Response {
  return rejectUnsafeCrossOriginRequest(request) ?? NextResponse.next();
}

export const config = {
  matcher: "/api/:path*",
};
