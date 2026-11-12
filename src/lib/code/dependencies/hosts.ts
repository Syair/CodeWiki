/**
 * The hosts a source file names in its string literals, with no Agent call.
 *
 * An API called with a generic HTTP client leaves no package to recognize; the
 * only trace is the URL. This reads URL hosts out of string and template
 * literals, so a comment, a docstring or prose never counts. A host is a
 * candidate name and nothing more: whether `api.github.com` is a dependency is
 * decided elsewhere (bench/experiments/dependency-naming/).
 *
 * What it cannot see, by construction: a URL assembled from parts, a host that
 * comes from the environment, and a URL whose host starts with an
 * interpolation (`https://${shop}.myshopify.com`).
 */

import type { Node } from "web-tree-sitter";
import { withTree, type LangId } from "@/lib/code/treesitter";

export type HostMention = {
  /** Lower-case host, without port. */
  host: string;
  /** 1-based line of the literal that names it. */
  line: number;
};

/** A URL with a network scheme. The host stops at the first character a host cannot hold. */
const URL_HOST = /\b(?:https?|wss?):\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)/g;

/**
 * A literal that is a host and nothing else (`"smtp.sendgrid.net"`). Three
 * labels at least: two-label names are too often a file, a module or a package
 * (`socket.io`, `index.js`).
 */
const BARE_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?){2,}$/;

/** Top-level domains a bare host may end in. A scheme-less literal needs this much proof it is a host. */
const BARE_HOST_TLDS: ReadonlySet<string> = new Set([
  "com", "net", "org", "io", "dev", "app", "ai", "co", "cloud", "sh", "so", "to", "me", "tech",
]);

const STRING_TYPES: Record<string, ReadonlySet<string>> = {
  python: new Set(["string"]),
  default: new Set(["string", "template_string"]),
};

/** Hosts that name no one: loopback, documentation names (RFC 2606, RFC 6761) and namespaces. */
function isPlaceholder(host: string): boolean {
  if (!host.includes(".")) return true;
  if (/^\d+(\.\d+){3}$/.test(host)) return true;
  if (/(^|\.)(localhost|local|test|invalid|example|internal|lan)$/.test(host)) return true;
  if (/(^|\.)example\.(com|org|net|edu)$/.test(host)) return true;
  if (/(^|\.)(w3\.org|schema\.org|json-schema\.org|xmlsoap\.org|purl\.org)$/.test(host)) return true;
  // `foo.bar`-style fillers and names with a numeric or one-letter TLD are not hosts.
  const tld = host.slice(host.lastIndexOf(".") + 1);
  return !/^[a-z]{2,}$/.test(tld);
}

function isPythonDocstring(node: Node): boolean {
  return node.parent?.type === "expression_statement" && node.parent.namedChildCount === 1;
}

export async function extractHosts(source: string, lang: LangId): Promise<HostMention[]> {
  // Cheap gate: most files name no host at all, and parsing is the cost.
  if (!source.includes("://") && !/\.(?:com|net|org|io|dev|app|ai|co|cloud)\b/.test(source)) return [];
  const types = STRING_TYPES[lang] ?? STRING_TYPES.default;
  const found =
    (await withTree(source, lang, (root) => {
      const out: HostMention[] = [];
      const seen = new Set<string>();
      const add = (raw: string, line: number) => {
        const host = raw.toLowerCase();
        if (isPlaceholder(host)) return;
        const key = `${host}\0${line}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ host, line });
      };
      const visit = (node: Node) => {
        if (types.has(node.type)) {
          if (lang === "python" && isPythonDocstring(node)) return;
          const text = node.text;
          const line = node.startPosition.row + 1;
          for (const match of text.matchAll(URL_HOST)) {
            // An interpolation right after the host means the host is only a prefix of the real one.
            const after = text[match.index + match[0].length] ?? "";
            if (after === "$" || after === "{") continue;
            const offset = text.slice(0, match.index).split("\n").length - 1;
            add(match[1], line + offset);
          }
          const inner = text.replace(/^[a-zA-Z]*(?:"""|'''|["'`])|(?:"""|'''|["'`])$/g, "");
          if (BARE_HOST.test(inner) && BARE_HOST_TLDS.has(inner.slice(inner.lastIndexOf(".") + 1))) {
            add(inner, line);
          }
          return;
        }
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (child) visit(child);
        }
      };
      visit(root);
      return out;
    })) ?? [];
  return found;
}
