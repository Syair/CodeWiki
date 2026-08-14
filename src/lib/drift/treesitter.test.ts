import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  langForPath,
  locateSymbolLine,
  resolveSymbol,
  indexSymbols,
  selectDeclaration,
  grammarSearchPaths,
  _clearSymbolIndexCache,
  _symbolIndexCacheSizeForTests,
  _loadLanguageForTests,
  _resetTreeSitterRuntimeForTests,
  _setTreeSitterRuntimeForTests,
} from "./treesitter";
import { MAX_CITED_FILE_BYTES } from "./read-source";

describe("langForPath", () => {
  it.each([
    ["src/a.ts", "typescript"],
    ["src/a.mts", "typescript"],
    ["src/a.cts", "typescript"],
    ["src/a.tsx", "tsx"],
    ["src/a.js", "javascript"],
    ["src/a.mjs", "javascript"],
    ["src/a.cjs", "javascript"],
    ["src/a.jsx", "javascript"],
    ["src/a.py", "python"],
    ["src/a.go", "go"],
    ["src/a.rs", "rust"],
    ["src/A.java", "java"],
  ] as const)("%s → %s", (path, lang) => {
    expect(langForPath(path)).toBe(lang);
  });

  it("returns null for unsupported extensions", () => {
    expect(langForPath("src/a.rb")).toBeNull();
    expect(langForPath("Makefile")).toBeNull();
    expect(langForPath("src/a.TS".toLowerCase())).toBe("typescript");
  });
});

describe("tree-sitter runtime memo rejection recovery", () => {
  afterEach(() => {
    _resetTreeSitterRuntimeForTests();
  });

  it("evicts a failed runtime init and shares each concurrent attempt", async () => {
    let initCalls = 0;
    const init = vi.fn(async () => {
      initCalls += 1;
      if (initCalls === 1) throw new Error("runtime unavailable");
    });
    const load = vi.fn(async () => ({} as never));
    _setTreeSitterRuntimeForTests({ init, load });

    const failed = await Promise.allSettled([
      _loadLanguageForTests("typescript"),
      _loadLanguageForTests("typescript"),
    ]);
    expect(failed.every((result) => result.status === "rejected")).toBe(true);
    expect(init).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([
      _loadLanguageForTests("typescript"),
      _loadLanguageForTests("typescript"),
    ]);

    expect(first).toBe(second);
    expect(init).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("evicts a failed language load while retaining the initialized runtime", async () => {
    let loadCalls = 0;
    const init = vi.fn(async () => {});
    const load = vi.fn(async () => {
      loadCalls += 1;
      if (loadCalls === 1) throw new Error("grammar unavailable");
      return {} as never;
    });
    _setTreeSitterRuntimeForTests({ init, load });

    await expect(_loadLanguageForTests("go")).rejects.toThrow(
      "grammar unavailable",
    );
    const [first, second] = await Promise.all([
      _loadLanguageForTests("go"),
      _loadLanguageForTests("go"),
    ]);

    expect(first).toBe(second);
    expect(init).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

/**
 * `scripts/build-mcp.mjs` vendors the grammars into `dist/node_modules`, shared
 * with the Next standalone server. The probe used to look only *inside* the
 * running module's directory, so `dist/mcp/server.mjs` — spawned by an external
 * agent with cwd set to the target repo — found none of its three candidates and
 * fell back to a path it knew was absent, taking down symbol resolution on the
 * one surface agents actually use.
 */
describe("grammarSearchPaths (where the published bundle looks for wasm)", () => {
  const rel = "tree-sitter-typescript/tree-sitter-typescript.wasm";
  const vendored = resolve("/pkg/dist", "node_modules", rel);

  it("reaches dist/node_modules from dist/mcp", () => {
    expect(grammarSearchPaths("/target/repo", "/pkg/dist/mcp", rel)).toContain(
      vendored,
    );
  });

  it("reaches dist/node_modules from dist", () => {
    expect(grammarSearchPaths("/target/repo", "/pkg/dist", rel)).toContain(vendored);
  });

  it("tries the target repo's cwd first, then the module's own homes", () => {
    const paths = grammarSearchPaths("/target/repo", "/pkg/dist/mcp", rel);
    expect(paths[0]).toBe(resolve("/target/repo", "node_modules", rel));
    expect(paths.indexOf(resolve("/pkg/dist/mcp", "node_modules", rel))).toBeLessThan(
      paths.indexOf(vendored),
    );
  });

  it("falls back to cwd alone when there is no import.meta.url", () => {
    expect(grammarSearchPaths("/target/repo", null, rel)).toEqual([
      resolve("/target/repo", "node_modules", rel),
    ]);
  });
});

const TS_SOURCE = `import { x } from "./x";

export function login(user: string): boolean {
  return user.length > 0;
}

export const RETRIES = 3;

const arrowFn = (a: number) => a * 2;

export class Session {
  expires: number = 0;

  refresh(token: string): void {
    this.expires = token.length;
  }
}

interface Options {
  retries: number;
}

type Result = { ok: boolean };

enum Mode {
  A,
  B,
}

const mention = "function notAFunction() {}";
// function alsoNotAFunction() {}
`;

const TS_GROUPED_SOURCE = `// keep this file-level comment out of symbol evidence
export const first = 1, /* sibling comment */ second = 2;
export const standalone = 3;
`;

describe("resolveSymbol (typescript)", () => {
  it("resolves a function declaration with line range and signature", async () => {
    const resolved = await resolveSymbol(TS_SOURCE, "typescript", "login");
    expect(resolved).not.toBeNull();
    expect(resolved!.startLine).toBe(3);
    expect(resolved!.endLine).toBe(5);
    expect(resolved!.text).toContain("export function login");
    expect(resolved!.signature).toBe(
      "function login(user: string): boolean",
    );
  });

  it("covers the export statement for exported consts", async () => {
    const resolved = await resolveSymbol(TS_SOURCE, "typescript", "RETRIES");
    expect(resolved!.text).toBe("export const RETRIES = 3;");
  });

  it("covers the whole statement for arrow functions", async () => {
    const resolved = await resolveSymbol(TS_SOURCE, "typescript", "arrowFn");
    expect(resolved!.text).toBe("const arrowFn = (a: number) => a * 2;");
  });

  it("resolves classes, interfaces, type aliases, and enums", async () => {
    for (const symbol of ["Session", "Options", "Result", "Mode"]) {
      expect(await resolveSymbol(TS_SOURCE, "typescript", symbol)).not.toBeNull();
    }
  });

  it("resolves a method through a dotted name", async () => {
    const resolved = await resolveSymbol(
      TS_SOURCE,
      "typescript",
      "Session.refresh",
    );
    expect(resolved).not.toBeNull();
    expect(resolved!.text).toContain("refresh(token: string)");
    expect(resolved!.signature).toBe("refresh(token: string): void");
  });

  it("returns null for a symbol that does not exist", async () => {
    expect(await resolveSymbol(TS_SOURCE, "typescript", "logout")).toBeNull();
  });

  it("does not match names that only appear inside strings or comments", async () => {
    expect(
      await resolveSymbol(TS_SOURCE, "typescript", "notAFunction"),
    ).toBeNull();
    expect(
      await resolveSymbol(TS_SOURCE, "typescript", "alsoNotAFunction"),
    ).toBeNull();
  });

  it("isolates multi-declarators while retaining standalone export wrappers", async () => {
    const first = await resolveSymbol(TS_GROUPED_SOURCE, "typescript", "first");
    const second = await resolveSymbol(TS_GROUPED_SOURCE, "typescript", "second");
    const standalone = await resolveSymbol(
      TS_GROUPED_SOURCE,
      "typescript",
      "standalone",
    );

    expect(first).toMatchObject({
      text: "first = 1",
      startLine: 2,
      endLine: 2,
      signature: "first = 1",
    });
    expect(second).toMatchObject({
      text: "second = 2",
      startLine: 2,
      endLine: 2,
      signature: "second = 2",
    });
    expect(standalone).toMatchObject({
      text: "export const standalone = 3;",
      startLine: 3,
      endLine: 3,
    });
    expect(first!.text).not.toContain("second");
    expect(second!.text).not.toContain("first");
  });
});

describe("indexSymbols (one parse, parity with resolveSymbol)", () => {
  const names = [
    "login",
    "RETRIES",
    "arrowFn",
    "Session",
    "Options",
    "Result",
    "Mode",
    "refresh",
  ];

  it("resolves each declaration identically to a per-symbol resolveSymbol call", async () => {
    const index = await indexSymbols(TS_SOURCE, "typescript");
    for (const name of names) {
      const viaResolve = await resolveSymbol(TS_SOURCE, "typescript", name);
      expect(selectDeclaration(index, name)).toEqual(viaResolve);
    }
  });

  it("indexes the nested method by its final segment (dotted-name lookup)", async () => {
    const index = await indexSymbols(TS_SOURCE, "typescript");
    const viaResolve = await resolveSymbol(TS_SOURCE, "typescript", "Session.refresh");
    expect(selectDeclaration(index, "Session.refresh")).toEqual(viaResolve);
    expect(index.get("refresh")?.[0].container).toBe("Session");
  });

  it("omits names that only appear in strings/comments and never-declared names", async () => {
    const index = await indexSymbols(TS_SOURCE, "typescript");
    expect(index.get("notAFunction")).toBeUndefined();
    expect(index.get("alsoNotAFunction")).toBeUndefined();
    expect(index.get("logout")).toBeUndefined();
  });

  it("keeps every same-named declaration, not just the first", async () => {
    const source = `class Legacy { handle(req: string) { return req; } }\nexport function handle(req: string) { return req.toUpperCase(); }\n`;
    const index = await indexSymbols(source, "typescript");
    expect(index.get("handle")).toHaveLength(2);
    expect(index.get("handle")!.map((d) => d.container)).toEqual(["Legacy", null]);
  });
});

describe("indexSymbols — content-keyed memo (COD-perf)", () => {
  it("serves byte-identical source from the memo (same index instance)", async () => {
    _clearSymbolIndexCache();
    const first = await indexSymbols(TS_SOURCE, "typescript");
    const second = await indexSymbols(TS_SOURCE, "typescript");
    // Referential equality is the observable: a recompute constructs a new Map.
    expect(second).toBe(first);
  });

  it("re-parses when the source bytes change", async () => {
    _clearSymbolIndexCache();
    const first = await indexSymbols(TS_SOURCE, "typescript");
    const second = await indexSymbols(TS_SOURCE + "\nexport const added = 1;\n", "typescript");
    expect(second).not.toBe(first);
    expect(second.get("added")).toBeDefined();
    expect(first.get("added")).toBeUndefined();
  });

  it("keys on language as well as content", async () => {
    _clearSymbolIndexCache();
    const source = "export function ambiguous() { return 1; }\n";
    const ts = await indexSymbols(source, "typescript");
    const js = await indexSymbols(source, "javascript");
    expect(js).not.toBe(ts);
  });

  it("recomputes after the cache is cleared", async () => {
    const first = await indexSymbols(TS_SOURCE, "typescript");
    _clearSymbolIndexCache();
    const second = await indexSymbols(TS_SOURCE, "typescript");
    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });

  it("rejects oversized UTF-8 sources before hashing/parsing or retaining them", async () => {
    _clearSymbolIndexCache();
    const source = Buffer.alloc(MAX_CITED_FILE_BYTES + 1, 0x61).toString("utf8");
    await expect(indexSymbols(source, "typescript")).rejects.toThrow(
      `Cited source exceeds the ${MAX_CITED_FILE_BYTES}-byte budget`,
    );
    expect(_symbolIndexCacheSizeForTests()).toBe(0);
  });
});

/**
 * Same-named declarations used to resolve first-in-document-order, silently.
 * A citation then compared its captured hash against the *other* declaration
 * and reported Fresh however much the cited one changed — the exact false
 * negative drift exists to prevent.
 */
describe("resolveSymbol — same name declared twice", () => {
  const SHADOWED = `class Legacy {
  handle(req: string) {
    return req;
  }
}

export function handle(req: string) {
  return req.toUpperCase();
}
`;

  it("a bare citation means the file-scope declaration, not an earlier method", async () => {
    const resolved = await resolveSymbol(SHADOWED, "typescript", "handle");
    expect(resolved!.text).toContain("req.toUpperCase()");
    expect(resolved!.ambiguous).toBeFalsy();
  });

  // Declared the other way round on purpose: first-in-document-order would
  // hand back the exported function, so this only passes if the qualifier
  // actually selects the declaration rather than being sliced off and dropped.
  it("a dotted citation honours its qualifier instead of discarding it", async () => {
    const source = `export function handle(req: string) {
  return req.toUpperCase();
}

class Legacy {
  handle(req: string) {
    return req;
  }
}
`;
    const resolved = await resolveSymbol(source, "typescript", "Legacy.handle");
    expect(resolved!.text).toContain("return req;");
    expect(resolved!.text).not.toContain("toUpperCase");
    expect(resolved!.ambiguous).toBeFalsy();
  });

  it("flags ambiguity when neither declaration can be singled out", async () => {
    const source = `export const systemGit = {
  async headSha(cwd: string) {
    return "real";
  },
};

export function createFakeGit() {
  return {
    async headSha() {
      return "fake";
    },
  };
}
`;
    const resolved = await resolveSymbol(source, "typescript", "headSha");
    expect(resolved).not.toBeNull();
    expect(resolved!.ambiguous).toBe(true);
  });

  it("exposes container-qualified candidates for an ambiguous bare name", async () => {
    const source = `export const api = {
  handle(req: string) { return req; },
};

export const legacy = {
  handle(req: string) { return req.trim(); },
};
`;
    const ambiguous = await resolveSymbol(source, "typescript", "handle");
    expect(ambiguous).toMatchObject({
      ambiguous: true,
      ambiguousContainers: ["api", "legacy"],
    });

    const qualified = await resolveSymbol(source, "typescript", "api.handle");
    expect(qualified).toMatchObject({ container: "api" });
    expect(qualified!.ambiguous).toBeFalsy();
    expect(qualified!.text).toContain("return req;");
  });

  it("a class is not ambiguous with its own constructor", async () => {
    const resolved = await resolveSymbol(JAVA_SOURCE, "java", "Session");
    expect(resolved!.ambiguous).toBeFalsy();
    expect(resolved!.text).toContain("public class Session");
  });
});

/**
 * `export const f = (…) => …` parses to a variable_declarator, which has no
 * `body` field — the head used to fall back to "everything up to the first
 * newline", i.e. the whole declaration for a one-line arrow and a `f = (` stub
 * for a multi-line one. Either way `signature_hash` tracked the body and
 * ADR-0002's signature-vs-body distinction never fired for the form this
 * codebase is mostly written in.
 */
describe("signatureOf — arrow-function consts", () => {
  it("is the head, not the body, for a one-line arrow", async () => {
    const source = `export const add = (a: number, b: number) => a + b;\n`;
    const resolved = await resolveSymbol(source, "typescript", "add");
    expect(resolved!.signature).toBe("add = (a: number, b: number)");
  });

  it("survives a body-only change but moves when the parameters do", async () => {
    const sig = async (src: string) =>
      (await resolveSymbol(src, "typescript", "add"))!.signature;
    const base = await sig(`export const add = (a: number, b: number) => a + b;\n`);
    expect(await sig(`export const add = (a: number, b: number) => a - b;\n`)).toBe(base);
    expect(await sig(`export const add = (a: number, b: string) => a + b;\n`)).not.toBe(
      base,
    );
  });

  it("covers the type annotation and return type of a multi-line arrow", async () => {
    const source = `export const run: Runner = async (\n  input: string,\n): Promise<void> => {\n  await go(input);\n};\n`;
    const resolved = await resolveSymbol(source, "typescript", "run");
    expect(resolved!.signature).toContain("run: Runner");
    expect(resolved!.signature).toContain("input: string");
    expect(resolved!.signature).toContain("Promise<void>");
    expect(resolved!.signature).not.toContain("await go");
  });

  it("leaves non-function consts on the first-line rule", async () => {
    const resolved = await resolveSymbol(TS_SOURCE, "typescript", "RETRIES");
    expect(resolved!.signature).toBe("RETRIES = 3");
  });
});

describe("resolveSymbol (tsx)", () => {
  it("resolves a component function in a tsx file", async () => {
    const source = `export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\n`;
    const resolved = await resolveSymbol(source, "tsx", "Button");
    expect(resolved).not.toBeNull();
    expect(resolved!.startLine).toBe(1);
  });
});

describe("resolveSymbol (javascript)", () => {
  it("resolves functions and vars", async () => {
    const source = `function greet(name) {\n  return "hi " + name;\n}\nmodule.exports = { greet };\nvar LIMIT = 10;\n`;
    expect(await resolveSymbol(source, "javascript", "greet")).not.toBeNull();
    const limit = await resolveSymbol(source, "javascript", "LIMIT");
    expect(limit!.text).toBe("var LIMIT = 10;");
  });

  it("isolates a multi-declarator var in JavaScript", async () => {
    const source = `let first = 1, second = 2;\n`;
    expect(await resolveSymbol(source, "javascript", "first")).toMatchObject({
      text: "first = 1",
      startLine: 1,
      endLine: 1,
    });
    expect(await resolveSymbol(source, "javascript", "second")).toMatchObject({
      text: "second = 2",
      startLine: 1,
      endLine: 1,
    });
  });

  it("indexes top-level and class members but excludes function locals", async () => {
    const source = `const topLevel = 1;
class Box {
  field = 2;
  method() {
    let localVar = 3;
    localVar = 4;
    function nestedNamed() { return localVar; }
    return localVar;
  }
}
function outer() {
  const outerLocal = 5;
  outerLocal = 6;
}
`;
    expect(await resolveSymbol(source, "javascript", "topLevel")).not.toBeNull();
    expect(await resolveSymbol(source, "javascript", "Box")).not.toBeNull();
    expect(await resolveSymbol(source, "javascript", "Box.field")).not.toBeNull();
    expect(await resolveSymbol(source, "javascript", "Box.method")).not.toBeNull();
    expect(await resolveSymbol(source, "javascript", "nestedNamed")).not.toBeNull();
    expect(await resolveSymbol(source, "javascript", "localVar")).toBeNull();
    expect(await resolveSymbol(source, "javascript", "outerLocal")).toBeNull();
  });
});

const PY_SOURCE = `import os

MAX_RETRIES = 5

def login(user):
    return bool(user)

class Session:
    def refresh(self, token):
        self.expires = len(token)
`;

describe("resolveSymbol (python)", () => {
  it("resolves a function definition with signature", async () => {
    const resolved = await resolveSymbol(PY_SOURCE, "python", "login");
    expect(resolved).not.toBeNull();
    expect(resolved!.startLine).toBe(5);
    expect(resolved!.signature).toBe("def login(user):");
  });

  it("resolves a class and a dotted method", async () => {
    expect(await resolveSymbol(PY_SOURCE, "python", "Session")).not.toBeNull();
    const method = await resolveSymbol(PY_SOURCE, "python", "Session.refresh");
    expect(method!.text).toContain("def refresh");
  });

  it("resolves a module-level assignment as the whole statement", async () => {
    const resolved = await resolveSymbol(PY_SOURCE, "python", "MAX_RETRIES");
    expect(resolved!.text).toBe("MAX_RETRIES = 5");
  });

  it("returns null for a missing symbol", () => {
    return expect(
      resolveSymbol(PY_SOURCE, "python", "logout"),
    ).resolves.toBeNull();
  });

  it("indexes module/class assignments but excludes function locals", async () => {
    const source = `TOP_LEVEL = 1
class Box:
    class_field = 2
    def method(self):
        local_var = 3
        local_var = 4
        def nested_named():
            return local_var
        return local_var

def outer():
    outer_local = 5
    outer_local = 6
`;
    expect(await resolveSymbol(source, "python", "TOP_LEVEL")).not.toBeNull();
    expect(await resolveSymbol(source, "python", "Box")).not.toBeNull();
    expect(await resolveSymbol(source, "python", "class_field")).not.toBeNull();
    expect(await resolveSymbol(source, "python", "Box.method")).not.toBeNull();
    expect(await resolveSymbol(source, "python", "nested_named")).not.toBeNull();
    expect(await resolveSymbol(source, "python", "local_var")).toBeNull();
    expect(await resolveSymbol(source, "python", "outer_local")).toBeNull();
  });
});

const GO_SOURCE = `package auth

const MaxRetries = 5

type Session struct {
	Expires int
}

func Login(user string) bool {
	return len(user) > 0
}

func (s *Session) Refresh(token string) {
	s.Expires = len(token)
}

var msg = "func NotAFunc() {}"
`;

const GO_GROUPED_SOURCE = `package auth

// Keep declaration comments outside symbol evidence.
const (
\t// Alpha docs
\tAlpha = 1 // Alpha's trailing comment
\t// Beta docs
\tBeta = 2
)

var (
\tFirst int = 1
\tSecond int = 2
)

type (
\tThing struct{}
\tAlias = string
)

const Solo = 3
var SoloVar int = 4
type SoloType struct{}
`;

describe("resolveSymbol (go)", () => {
  it("resolves a function declaration with signature", async () => {
    const resolved = await resolveSymbol(GO_SOURCE, "go", "Login");
    expect(resolved).not.toBeNull();
    expect(resolved!.signature).toBe("func Login(user string) bool");
  });

  it("resolves a type declaration as the whole statement", async () => {
    const resolved = await resolveSymbol(GO_SOURCE, "go", "Session");
    expect(resolved!.text).toContain("type Session struct");
  });

  it("resolves a method, including via dotted name", async () => {
    const direct = await resolveSymbol(GO_SOURCE, "go", "Refresh");
    expect(direct).not.toBeNull();
    const dotted = await resolveSymbol(GO_SOURCE, "go", "Session.Refresh");
    expect(dotted!.text).toContain("func (s *Session) Refresh");
  });

  it("resolves a const declaration", async () => {
    const resolved = await resolveSymbol(GO_SOURCE, "go", "MaxRetries");
    expect(resolved!.text).toContain("MaxRetries = 5");
  });

  it("ignores names inside string literals", async () => {
    expect(await resolveSymbol(GO_SOURCE, "go", "NotAFunc")).toBeNull();
  });

  it("isolates every grouped const/var/type spec and keeps standalone declarations whole", async () => {
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Alpha")).toMatchObject({
      text: "Alpha = 1",
      startLine: 6,
      endLine: 6,
      signature: "Alpha = 1",
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Beta")).toMatchObject({
      text: "Beta = 2",
      startLine: 8,
      endLine: 8,
      signature: "Beta = 2",
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "First")).toMatchObject({
      text: "First int = 1",
      startLine: 12,
      endLine: 12,
      signature: "First int = 1",
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Second")).toMatchObject({
      text: "Second int = 2",
      startLine: 13,
      endLine: 13,
      signature: "Second int = 2",
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Thing")).toMatchObject({
      text: "Thing struct{}",
      startLine: 17,
      endLine: 17,
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Alias")).toMatchObject({
      text: "Alias = string",
      startLine: 18,
      endLine: 18,
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "Solo")).toMatchObject({
      text: "const Solo = 3",
      startLine: 21,
      endLine: 21,
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "SoloVar")).toMatchObject({
      text: "var SoloVar int = 4",
      startLine: 22,
      endLine: 22,
    });
    expect(await resolveSymbol(GO_GROUPED_SOURCE, "go", "SoloType")).toMatchObject({
      text: "type SoloType struct{}",
      startLine: 23,
      endLine: 23,
    });
  });

  it("keeps grouped sibling edits out of a cited symbol's resolved text", async () => {
    const before = await resolveSymbol(GO_GROUPED_SOURCE, "go", "Alpha");
    const siblingChanged = await resolveSymbol(
      GO_GROUPED_SOURCE.replace("Beta = 2", "Beta = 200"),
      "go",
      "Alpha",
    );
    expect(siblingChanged).toEqual(before);
  });
});

const RUST_SOURCE = `pub const MAX_RETRIES: u32 = 5;

pub struct Session {
    expires: u64,
}

pub trait Refreshable {
    fn refresh(&mut self, token: &str);
}

impl Session {
    pub fn login(user: &str) -> bool {
        !user.is_empty()
    }
}

pub enum Mode {
    A,
    B,
}

// fn not_a_fn() {}
const MSG: &str = "fn also_not_a_fn() {}";
`;

describe("resolveSymbol (rust)", () => {
  it("resolves a function inside an impl block with signature", async () => {
    const resolved = await resolveSymbol(RUST_SOURCE, "rust", "login");
    expect(resolved).not.toBeNull();
    expect(resolved!.signature).toBe("pub fn login(user: &str) -> bool");
  });

  it("resolves a dotted impl method name", async () => {
    const resolved = await resolveSymbol(RUST_SOURCE, "rust", "Session.login");
    expect(resolved).not.toBeNull();
  });

  it("resolves structs, traits, enums, and consts", async () => {
    for (const symbol of ["Session", "Refreshable", "Mode", "MAX_RETRIES"]) {
      expect(await resolveSymbol(RUST_SOURCE, "rust", symbol)).not.toBeNull();
    }
  });

  it("ignores names inside comments and strings", async () => {
    expect(await resolveSymbol(RUST_SOURCE, "rust", "not_a_fn")).toBeNull();
    expect(await resolveSymbol(RUST_SOURCE, "rust", "also_not_a_fn")).toBeNull();
  });

  it("returns null for a missing symbol", async () => {
    expect(await resolveSymbol(RUST_SOURCE, "rust", "logout")).toBeNull();
  });
});

const JAVA_SOURCE = `package com.example;

public class Session {
    private int expires;

    public static final int MAX_RETRIES = 5;

    public Session(int expires) {
        this.expires = expires;
    }

    public boolean login(String user) {
        return !user.isEmpty();
    }
}

interface Refreshable {
    void refresh(String token);
}

enum Mode { A, B }

// class NotAClass {}
`;

describe("resolveSymbol (java)", () => {
  it("resolves a method with signature", async () => {
    const resolved = await resolveSymbol(JAVA_SOURCE, "java", "login");
    expect(resolved).not.toBeNull();
    expect(resolved!.signature).toBe("public boolean login(String user)");
  });

  it("resolves classes, interfaces, enums, constructors, and fields", async () => {
    for (const symbol of ["Session", "Refreshable", "Mode", "MAX_RETRIES"]) {
      expect(await resolveSymbol(JAVA_SOURCE, "java", symbol)).not.toBeNull();
    }
  });

  it("resolves a dotted method name", async () => {
    const resolved = await resolveSymbol(JAVA_SOURCE, "java", "Session.login");
    expect(resolved).not.toBeNull();
    expect(resolved!.text).toContain("public boolean login");
  });

  it("covers the whole field declaration for constants", async () => {
    const resolved = await resolveSymbol(JAVA_SOURCE, "java", "MAX_RETRIES");
    expect(resolved!.text).toBe(
      "public static final int MAX_RETRIES = 5;",
    );
  });

  it("ignores names inside comments", async () => {
    expect(await resolveSymbol(JAVA_SOURCE, "java", "NotAClass")).toBeNull();
  });
});

describe("locateSymbolLine (COD-45: tree-sitter-first, regex fallback)", () => {
  it("uses tree-sitter for a parseable file", async () => {
    const body = "// header\n\nexport function login() {\n  return true;\n}\n";
    // login is declared on line 3 — tree-sitter's authoritative startLine.
    expect(await locateSymbolLine(body, "src/a.ts", "login")).toBe(3);
  });

  it("falls back to the regex for an unsupported language", async () => {
    // Ruby isn't a tree-sitter grammar here; the regex finds `def login`.
    const body = "class Session\n  def login\n  end\nend\n";
    expect(await locateSymbolLine(body, "lib/session.rb", "login")).toBe(2);
  });

  it("returns null when the symbol is nowhere to be found", async () => {
    const body = "export function login() {}\n";
    expect(await locateSymbolLine(body, "src/a.ts", "logout")).toBeNull();
  });
});
