/**
 * The **API call** between two **Workspace** members: member A calls member
 * B when A's code requests a path that one of B's routes serves. Each one
 * keeps its evidence, the calling line and the route it reaches, and says
 * how sure the match is.
 *
 * The match is made from the source text alone (`http-routes.ts`), so it
 * can only be as sure as the text. It is *certain* when the request names a
 * path with no host and every segment the request spells out is one the
 * route serves; it is a *guess* when the request leaves a segment to run time
 * that the route spells out, or names a host, since which service a host is
 * cannot be read from the code. A request that a route of its own member
 * serves is a call inside that member and relates no two. A request two
 * members serve links to both, each as a guess.
 *
 * Read off the members' checkouts on every request and stored nowhere, like
 * the package dependencies beside it. A member that cannot be read is a
 * named gap. App only, like everything that reads a Workspace.
 */

import { stat } from "node:fs/promises";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { readHttpSurface, type HttpCall, type HttpRoute, type HttpSurface, type PathSegment } from "./http-routes";
import { memberName } from "./members";

export type ApiCallCertainty = "certain" | "guess";

/** One request of the calling member and the route of the called member it reaches. */
export type ApiCallEvidence = { call: HttpCall; route: HttpRoute; certainty: ApiCallCertainty };

/** Member `from` calls member `to`, with every request that does. */
export type ApiCall = {
  from: string;
  to: string;
  /** In `from`'s file order; never empty. */
  evidence: ApiCallEvidence[];
  /** Certain when any one request is certain. */
  certainty: ApiCallCertainty;
};

export type ApiGap = { kind: "not-registered" | "source-missing"; message: string };

export type MemberHttp = {
  identity: string;
  name: string;
  routes: number;
  calls: number;
  /** True when the reader stopped at its bound before reading every file. */
  truncated: boolean;
  gap: ApiGap | null;
};

export type WorkspaceApiCalls = { members: MemberHttp[]; calls: ApiCall[] };

export type SurfaceReader = (root: string) => Promise<HttpSurface>;

/** How a request's path meets a route's, or null when the route does not serve it. */
export function matchPath(call: readonly PathSegment[], route: readonly PathSegment[]): ApiCallCertainty | null {
  let certainty: ApiCallCertainty = "certain";
  for (let i = 0; i < route.length; i++) {
    const want = route[i]!;
    if (want.kind === "rest") {
      if (want.required && !call[i]) return null;
      return call[i]?.kind === "rest" ? "guess" : certainty;
    }
    const have = call[i];
    if (!have) return null;
    if (have.kind === "rest") return "guess";
    if (want.kind === "param") continue;
    if (have.kind === "param") certainty = "guess";
    else if (have.text !== want.text) return null;
  }
  return call.length === route.length ? certainty : null;
}

function serves(route: HttpRoute, call: HttpCall): ApiCallCertainty | null {
  if (route.method !== null && route.method !== call.method) return null;
  const path = matchPath(call.segments, route.segments);
  if (path === null) return null;
  return call.absolute ? "guess" : path;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Every API call between the members, ordered by caller, then callee, in the workspace's order. */
export async function readApiCalls(
  members: readonly ResolvedMember[],
  read: SurfaceReader = readHttpSurface,
): Promise<WorkspaceApiCalls> {
  const readings = await Promise.all(
    members.map(async (member) => {
      const base = { identity: member.identity, name: memberName(member) };
      if (!member.project) {
        const gap: ApiGap = { kind: "not-registered", message: `No longer a registered project: ${member.identity}` };
        return { info: { ...base, routes: 0, calls: 0, truncated: false, gap }, surface: null };
      }
      if (!(await isDirectory(member.project.path))) {
        const gap: ApiGap = { kind: "source-missing", message: `Source root not found: ${member.project.path}` };
        return { info: { ...base, routes: 0, calls: 0, truncated: false, gap }, surface: null };
      }
      const surface = await read(member.project.path);
      const info: MemberHttp = {
        ...base,
        routes: surface.routes.length,
        calls: surface.calls.length,
        truncated: surface.truncated,
        gap: null,
      };
      return { info, surface };
    }),
  );

  const calls: ApiCall[] = [];
  for (const caller of readings) {
    if (!caller.surface) continue;
    const byCallee = new Map<string, ApiCallEvidence[]>();
    for (const call of caller.surface.calls) {
      // Served by its own member: a call inside it.
      if (caller.surface.routes.some((route) => serves(route, call) !== null)) continue;
      const reached = readings.flatMap((callee) => {
        if (callee === caller || !callee.surface) return [];
        let match: { callee: string; route: HttpRoute; certainty: ApiCallCertainty } | null = null;
        for (const route of callee.surface.routes) {
          const certainty = serves(route, call);
          if (!certainty) continue;
          if (match) {
            match.certainty = "guess";
            break;
          }
          match = { callee: callee.info.identity, route, certainty };
        }
        return match ? [match] : [];
      });
      for (const { callee, route, certainty } of reached) {
        const evidence = byCallee.get(callee) ?? [];
        evidence.push({ call, route, certainty: reached.length > 1 ? "guess" : certainty });
        byCallee.set(callee, evidence);
      }
    }
    for (const callee of readings) {
      const evidence = byCallee.get(callee.info.identity);
      if (!evidence) continue;
      calls.push({
        from: caller.info.identity,
        to: callee.info.identity,
        evidence,
        certainty: evidence.some((entry) => entry.certainty === "certain") ? "certain" : "guess",
      });
    }
  }
  return { members: readings.map(({ info }) => info), calls };
}
