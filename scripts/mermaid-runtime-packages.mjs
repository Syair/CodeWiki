// The Page validator binds DOMPurify to a JSDOM Window before importing Mermaid.
// Every server entry point needs the same installed DOMPurify instance.
// Pin Mermaid in package.json so the installed parser matches the bundled reader.
// The runtime uses jsdom 26 for Node 20.9. DOM tests depend on newer jsdom behavior.
export const JSDOM_RUNTIME_PACKAGE = "jsdom-runtime";
export const MERMAID_RENDER_PACKAGES = ["mermaid", "dompurify", JSDOM_RUNTIME_PACKAGE];

/** @param {string} name Turbopack's standalone external package name. */
export function mermaidAliasTarget(name) {
  const match = /^(.*)-[0-9a-f]{16}$/.exec(name);
  return MERMAID_RENDER_PACKAGES.find((pkg) => pkg === match?.[1]);
}
