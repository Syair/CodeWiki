// Barrel entry for /design-sync. Re-exports only the scoped design-system
// surface — the shadcn/base-ui primitives in components/ui and the MDX content
// components in components/mdx. Pointing the converter at this (instead of the
// synthesized whole-src entry) keeps the IIFE bundle free of app/server code
// (next/*, zustand stores, web-tree-sitter, sigma, etc.).
export * from "@/components/ui/button";
export * from "@/components/ui/card";
export * from "@/components/ui/badge";
export * from "@/components/ui/separator";
export * from "@/components/ui/tooltip";
export * from "@/components/ui/checkbox";
export * from "@/components/ui/collapsible";
export * from "@/components/ui/dropdown-menu";
export * from "@/components/ui/input";
// MDX content components, exported per-file to keep Mermaid out of the bundle:
// Mermaid dynamic-imports the mermaid lib (d3/dagre/cytoscape/katex), which
// inlines to ~7 MB and blows past the 5 MB upload limit. It stays in the app's
// MDX vocabulary but is intentionally not part of this synced DS bundle.
export * from "@/components/mdx/Note";
export * from "@/components/mdx/Citation";
export * from "@/components/mdx/CrossLink";
export * from "@/components/mdx/CodeEmbed";
export * from "@/components/mdx/Step";
export * from "@/components/mdx/Tabs";
export * from "@/components/mdx/Screenshot";
