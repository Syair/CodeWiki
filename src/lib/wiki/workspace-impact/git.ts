import { isFullSha, parseNameStatus, runGit, type GitRun } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import { compareChangedDeclarations, type CompareSymbolReference } from "@/lib/wiki/freshness/impact-io";
import { langForPath } from "@/lib/code/treesitter";
import type { ChangedFile } from "@/lib/wiki/freshness/impact";
import { isImpactPath, type ImpactChange } from "./schema";
import { compareChanges } from "./diff";
import { assertImpactDirectory, MAX_FILE_BYTES, type ImpactDirectory, type ScanBudget } from "./snapshot";

const LIST_BYTES = 2 * 1024 * 1024;

export class ImpactGit {
  private prefix = "";
  constructor(readonly root: string, private readonly signal: AbortSignal, private readonly directory?: ImpactDirectory) {}

  private async run(args: string[], maxBuffer = LIST_BYTES): Promise<GitRun> {
    this.signal.throwIfAborted();
    if (this.directory) await assertImpactDirectory(this.directory, this.signal);
    const result = await runGit(this.root, ["--literal-pathspecs", ...args], {
      signal: this.signal, maxBuffer, isolated: true,
    });
    if (this.directory) await assertImpactDirectory(this.directory, this.signal);
    this.signal.throwIfAborted();
    return result;
  }

  async checkout(): Promise<string | null> {
    // Ask the same Git process for the prefix and HEAD, both when pinning
    // this checkout and when verifying it again at the end of analysis.
    const answer = await this.run([
      "rev-parse", "--is-inside-work-tree", "--show-prefix", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}",
    ], 8192);
    const match = answer.ok ? /^true\r?\n([^\r\n]*)\r?\n([a-f0-9]+)\r?\n$/.exec(answer.stdout) : null;
    if (!match || !isFullSha(match[2]) ||
      (match[1] && (!match[1].endsWith("/") || !isImpactPath(match[1].slice(0, -1))))) return null;
    this.prefix = match[1];
    return match[2];
  }

  async commit(ref: string): Promise<string | null> {
    const answer = await this.run(["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"], 8192);
    const sha = answer.ok ? answer.stdout.trim() : "";
    return isFullSha(sha) ? sha : null;
  }

  async requireCommit(ref: string): Promise<string> {
    const commit = await this.commit(ref);
    if (!commit) throw new OperationError("bad-request", "A revision did not resolve to a local commit.");
    return commit;
  }

  async changes(base: string, head: string) {
    const result = await this.run([
      "diff", "--relative", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty",
      "--name-status", "-z", "-M", "-l256", base, head, "--",
    ]);
    if (!result.ok) return { kind: result.kind === "timeout" ? "limit" : "unavailable" } as const;
    const changes = parseNameStatus(result.stdout, (path) => path);
    return { kind: "ok", changes: changes.sort(compareChanges) } as const;
  }

  async staged(head: string): Promise<string | null> {
    const result = await this.run(["diff", "--relative", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "-z", head, "--"]);
    return result.ok ? result.stdout : null;
  }

  async tree(head: string, path?: string): Promise<Map<string, string> | null> {
    const selected = path === undefined ? this.prefix : this.prefix + path;
    const result = await this.run(["ls-tree", "-r", "-z", "--full-tree", head, ...(selected ? ["--", selected] : [])]);
    if (!result.ok) return null;
    const entries = new Map<string, string>();
    for (const record of result.stdout.split("\0")) {
      const row = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(record);
      if (!row || !row[2].startsWith(this.prefix)) continue;
      const relative = row[2].slice(this.prefix.length);
      if (isImpactPath(relative)) entries.set(relative, row[1]);
    }
    return entries;
  }

  private async blob(path: string, commit: string, budget: ScanBudget) {
    if (budget.files === 0 || budget.bytes === 0) return { kind: "limit" } as const;
    budget.files--;
    const object = (await this.tree(commit, path))?.get(path);
    if (!object) return { kind: "unavailable" } as const;
    const measured = await this.run(["cat-file", "-s", object], 128);
    if (!measured.ok) return { kind: measured.kind === "timeout" ? "limit" : "unavailable" } as const;
    const size = measured.stdout.trim();
    if (!/^\d+$/.test(size)) return { kind: "unavailable" } as const;
    const blobBytes = Number(size);
    if (blobBytes > Math.min(MAX_FILE_BYTES, budget.bytes)) return { kind: "limit" } as const;
    // Charge the immutable object's byte size before streaming it, even if the process fails.
    budget.bytes -= blobBytes;
    const result = await this.run(["cat-file", "blob", object], Math.max(1, blobBytes));
    if (!result.ok) return { kind: result.kind === "timeout" ? "limit" : "unavailable" } as const;
    return { kind: "ok", path, source: result.stdout } as const;
  }

  async symbols(change: ImpactChange, base: string, head: string | null, budget: ScanBudget): Promise<{
    symbols: ChangedFile["symbols"];
    status: "ok" | "unavailable" | "limit" | "unsupported";
    referenceChange?: CompareSymbolReference;
    beforeRead?: boolean;
    afterRead?: boolean;
  }> {
    const before = change.oldPath ?? change.path;
    if (!langForPath(change.path) || !langForPath(before) || (head === null && change.status !== "deleted")) {
      return { symbols: null, status: "unsupported" };
    }
    const old = change.status === "added" ? { kind: "ok" as const, path: before, source: null } : await this.blob(before, base, budget);
    const current = change.status === "deleted" ? { kind: "ok" as const, path: change.path, source: null }
      : await this.blob(change.path, head!, budget);
    const proven = { beforeRead: old.kind === "ok" && old.source !== null, afterRead: current.kind === "ok" && current.source !== null };
    if (old.kind !== "ok" || current.kind !== "ok") return {
      ...proven, symbols: null, status: old.kind === "limit" || current.kind === "limit" ? "limit" : "unavailable",
    };
    const selected = await compareChangedDeclarations(old, current);
    this.signal.throwIfAborted();
    if (!selected) return { ...proven, symbols: null, status: "unavailable" };
    const { symbols, referenceChange } = selected;
    const bounded = Object.values(symbols).flat();
    if (bounded.length > 256 || bounded.some((symbol) => symbol.length > 256 || /[\p{Cc}]/u.test(symbol))) {
      return { ...proven, symbols: null, referenceChange, status: "limit" };
    }
    return { ...proven, symbols, referenceChange, status: "ok" };
  }
}
