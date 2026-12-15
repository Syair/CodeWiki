import type { ImpactHint } from "@/lib/wiki/workspace-impact/hint-schema";

/** A deterministic *search* control on the synthetic inventory. A matching
 * file still needs an independent witness. No expected file or answer enters here. */
export function sourceSearch(
  files: Record<string, string>, producer: string, diff: string, hint?: Pick<ImpactHint, "next">,
) {
  const terms = new Set(hint?.next.search);
  const changed = diff.split(/\r?\n/).filter(line => /^[+-](?![+-])/.test(line)).join("\n");
  for (const match of changed.matchAll(/\b[a-zA-Z_$][\w$]*(?:\.[\w$]+)*\b/g)) {
    if (match[0].length >= 3 && !/^(?:export|const|function|return|async|await|from|let|var|new)$/.test(match[0])) {
      terms.add(match[0]);
    }
    if (terms.size >= 24) break;
  }
  const route = /^diff --git a\/app(\/[^ ]+)\/route\.\w+ /m.exec(diff);
  if (route) terms.add(route[1]);
  const found = new Set<string>();
  const packages = new Set<string>();
  function follow(repo: string) {
    const manifest = files[repo + "/package.json"];
    if (manifest) packages.add(JSON.parse(manifest).name);
  }
  follow(producer);
  const source = Object.entries(files).filter(([path]) => !path.startsWith(producer + "/") && path.endsWith(".js"));
  for (const [path, text] of source) {
    if (![...terms].some(term => text.includes(term))) continue;
    found.add(path);
    follow(path.split("/")[0]);
  }
  let hops = 0;
  while (hops++ < 5) {
    const active = [...packages];
    for (const [path, text] of source) {
      if (found.has(path) || !active.some(name => text.includes('"' + name + '"'))) continue;
      found.add(path);
      follow(path.split("/")[0]);
    }
    if (active.length === packages.size) break;
  }
  return { files: [...found].sort(), searchedFiles: source.length, terms: terms.size, hops: Math.min(5, hops) };
}
