import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_IMPACT_FORM,
  WORKSPACE_DIR_PLACEHOLDER,
  impactCliCommand,
  impactFormFromParams,
  impactFormParams,
  impactRequest,
  quoteImpactArg,
  type ImpactForm,
} from "./request-form";
import { WorkspaceImpactRequestSchema } from "./schema";

const MEMBER = `im_${"a".repeat(64)}`;
const FEATURE = "01M9QM0000000000000000000A";

describe("Workspace impact form (COD-309)", () => {
  it("round-trips its inputs through the URL, and reads nothing it does not understand", () => {
    const seeds: ImpactForm = {
      member: MEMBER,
      mode: "seeds",
      base: "HEAD~1",
      head: "HEAD",
      seeds: [
        { kind: "file", path: "src/orders.ts" },
        { kind: "symbol", path: "src/orders.ts", symbol: "OrderService.fetchOrder" },
        { kind: "feature", featureId: FEATURE },
      ],
    };
    expect(impactFormFromParams(new URLSearchParams(impactFormParams(seeds)))).toEqual(seeds);
    const commits: ImpactForm = { ...DEFAULT_IMPACT_FORM, member: MEMBER, base: "main", head: "feature/x" };
    expect(impactFormFromParams(impactFormParams(commits))).toEqual(commits);
    // A broken or foreign query falls back to the defaults rather than guessing.
    expect(impactFormFromParams({ mode: "diff", seeds: "{not json" })).toEqual(DEFAULT_IMPACT_FORM);
    expect(impactFormFromParams({ mode: "seeds", seeds: JSON.stringify([{ kind: "shell", cmd: "rm" }]) }).seeds).toEqual(
      DEFAULT_IMPACT_FORM.seeds,
    );
  });

  it("checks a request against the shared V1 schema, naming each field's problem", () => {
    const ok = impactRequest("w1", { ...DEFAULT_IMPACT_FORM, member: MEMBER, base: " HEAD~2 " });
    expect(ok).toEqual({
      ok: true,
      request: { version: 1, workspaceId: "w1", member: MEMBER, input: { kind: "commits", base: "HEAD~2", head: "HEAD" } },
    });
    if (ok.ok) expect(WorkspaceImpactRequestSchema.parse(ok.request)).toBeTruthy();

    const bad = impactRequest("w1", { ...DEFAULT_IMPACT_FORM, member: "", base: "--upload-pack=evil", head: "" });
    expect(bad).toMatchObject({ ok: false });
    if (!bad.ok) {
      expect(bad.problems).toEqual(expect.arrayContaining([
        "Choose the project the change is in.",
        expect.stringContaining("Enter a local commit, branch or tag such as HEAD~1"),
        expect.stringContaining("Enter a local commit, branch or tag such as HEAD"),
      ]));
    }
    const seeds = impactRequest("w1", {
      ...DEFAULT_IMPACT_FORM,
      member: MEMBER,
      mode: "seeds",
      seeds: [{ kind: "file", path: "../outside.ts" }, { kind: "symbol", path: "src/a.ts", symbol: "" }],
    });
    expect(seeds).toMatchObject({ ok: false });
    if (!seeds.ok) {
      expect(seeds.problems).toEqual([
        expect.stringContaining("Seed 1 path: enter a repository-relative path"),
        expect.stringContaining("Seed 2 symbol"),
      ]);
    }
  });

  it("writes the same analysis as a CLI command for POSIX shells and PowerShell, quoting every value and copying no local path", () => {
    const request = {
      version: 1 as const,
      workspaceId: "w1",
      member: MEMBER,
      input: { kind: "seeds" as const, seeds: [{ kind: "file" as const, path: "src/it's $HOME/`x`.ts" }] },
    };
    const posix = impactCliCommand(request, "posix");
    const powershell = impactCliCommand(request, "powershell");
    for (const lines of [posix, powershell]) {
      expect(lines.join("\n")).toContain(WORKSPACE_DIR_PLACEHOLDER);
      expect(lines.join("\n")).not.toMatch(/[A-Z]:\\|\/Users\/|\/home\//);
    }
    expect(posix).toEqual([
      `WORKSPACE_DIR='<workspace-save-location>'`,
      `printf '%s' '[{"kind":"file","path":"src/it'\\''s $HOME/\`x\`.ts"}]' | codewiki workspace-impact summary --workspace "$WORKSPACE_DIR" --member '${MEMBER}' seeds -`,
    ]);
    expect(powershell).toEqual([
      `$WorkspaceDir = '<workspace-save-location>'`,
      `'[{"kind":"file","path":"src/it''s $HOME/\`x\`.ts"}]' | codewiki workspace-impact summary --workspace $WorkspaceDir --member '${MEMBER}' seeds -`,
    ]);
    expect(impactCliCommand({ ...request, input: { kind: "commits", base: "HEAD~1", head: "main^2" } }, "posix")[1]).toBe(
      `codewiki workspace-impact summary --workspace "$WORKSPACE_DIR" --member '${MEMBER}' commits 'HEAD~1' 'main^2'`,
    );
  });

  it("quotes so that a POSIX shell reads back the exact value", ({ skip }) => {
    try {
      execFileSync("sh", ["-c", "true"]);
    } catch {
      return skip();
    }
    for (const value of [`it's`, `$HOME`, "`date`", `a"b`, `x'; rm -rf /; '`, `^~/.+`]) {
      expect(execFileSync("sh", ["-c", `printf '%s' ${quoteImpactArg(value, "posix")}`], { encoding: "utf8" })).toBe(value);
    }
  });

  it("quotes so that PowerShell reads back the exact value", ({ skip }) => {
    const shell = ["pwsh", "powershell"].find((name) => {
      try {
        execFileSync(name, ["-NoProfile", "-Command", "exit 0"]);
        return true;
      } catch {
        return false;
      }
    });
    if (!shell) return skip();
    for (const value of [`it's`, `$HOME`, "`date`", `a"b`, `x'; Remove-Item -Recurse /; '`, `^~/.+`]) {
      const script = `[Console]::Out.Write(${quoteImpactArg(value, "powershell")})`;
      expect(execFileSync(shell, ["-NoProfile", "-Command", script], { encoding: "utf8" })).toBe(value);
    }
  }, 30_000);
});
