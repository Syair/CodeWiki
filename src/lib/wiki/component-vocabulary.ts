/**
 * The locked MDX component vocabulary shared by validation and rendering.
 *
 * Keep this module free of React/component imports: the headless MCP server
 * needs the names for validation, but must not pull browser-only UI libraries
 * (Mermaid, Lucide, etc.) into its startup bundle.
 */
export const ALLOWED_COMPONENT_NAMES = [
  "Citation",
  "CodeEmbed",
  "CrossLink",
  "Mermaid",
  "Note",
  "Screenshot",
  "ScreenshotAnnotation",
  "Step",
  "StepList",
  "Tab",
  "Tabs",
] as const;
