/**
 * GET /api/review/refs — what a person can compare in the current project:
 * local branches, the checked-out one, a default base, and recent commits.
 * Read-only git listing; no fetch.
 */

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { NextResponse } from "next/server";
import { handle } from "@/app/api/http-errors";
import { requireProjectTarget } from "@/app/api/preamble";
import type { ReviewRefs } from "@/lib/review/wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFile("git", args, { cwd, windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
}

export async function GET() {
  return handle(async () => {
    const { cwd } = await requireProjectTarget();
    const [branches, current, recent] = await Promise.all([
      git(cwd, ["for-each-ref", "--format=%(refname:short)", "--sort=-committerdate", "refs/heads"]).catch(() => ""),
      git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
      git(cwd, ["log", "-30", "--no-merges", "--format=%H%x1f%s"]).catch(() => ""),
    ]);
    const names = branches.split("\n").filter(Boolean);
    const body: ReviewRefs = {
      current: current || null,
      branches: names,
      defaultBase: ["main", "master", "trunk"].find((n) => names.includes(n)) ?? null,
      recent: recent
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [sha, subject] = line.split("\x1f");
          return { sha, subject: subject ?? "" };
        }),
    };
    return NextResponse.json(body);
  });
}
