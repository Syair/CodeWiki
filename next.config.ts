import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // web-tree-sitter is an emscripten module that locates its WASM at runtime
  // via fs — it must stay external to the server bundle (see lib/drift).
  serverExternalPackages: ["web-tree-sitter"],
};

export default nextConfig;
