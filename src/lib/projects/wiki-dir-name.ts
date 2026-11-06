/**
 * Default wiki directory name, relative to the codebase being documented: a
 * project with no `outputPath` override keeps its wiki at `<root>/.codewiki`
 * (ADR-0004, ADR-0023). It sits below both the registry, which applies the
 * default, and the wiki layer, which lays the directory out; free of `node:*`
 * imports so client components can use it too.
 */
export const WIKI_DIR = ".codewiki";
