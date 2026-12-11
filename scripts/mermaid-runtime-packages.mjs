// The Page validator binds DOMPurify to a JSDOM Window before importing Mermaid.
// Every server entry point needs the same installed DOMPurify instance.
// Pin Mermaid in package.json so the installed parser matches the bundled reader.
export const MERMAID_RENDER_PACKAGES = ["mermaid", "dompurify", "jsdom"];
