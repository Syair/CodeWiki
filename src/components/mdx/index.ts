/**
 * The locked component vocabulary available inside `.codewiki/*.mdx` pages.
 *
 * This map is passed to next-mdx-remote's renderer. Adding a new component
 * is an ADR-level decision (see ADR-0004) — every page already generated
 * must keep working with the resulting vocabulary.
 */

import type { ComponentType } from "react";
import { AtAGlance } from "./AtAGlance";
import { Citation } from "./Citation";
import { CodeEmbed } from "./CodeEmbed";
import { CrossLink } from "./CrossLink";
import { DataShape } from "./DataShape";
import { Mermaid } from "./Mermaid";
import { Note } from "./Note";
import { Screenshot, ScreenshotAnnotation } from "./Screenshot";
import { Step, StepList } from "./Step";
import { Tab, Tabs } from "./Tabs";
import { WorkedExample } from "./WorkedExample";

export { AtAGlance } from "./AtAGlance";
export { Citation, type CitationRef, CitationProvider } from "./Citation";
export { CodeEmbed } from "./CodeEmbed";
export { CrossLink, CrossLinkProvider } from "./CrossLink";
export { DataShape } from "./DataShape";
export { Mermaid } from "./Mermaid";
export { Note } from "./Note";
export { Screenshot, ScreenshotAnnotation, type Annotation } from "./Screenshot";
export { Step, StepList } from "./Step";
export { Tab, Tabs } from "./Tabs";
export { WorkedExample } from "./WorkedExample";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const MDX_COMPONENTS: Record<string, ComponentType<any>> = {
  AtAGlance,
  Citation,
  CodeEmbed,
  CrossLink,
  DataShape,
  Mermaid,
  Note,
  Screenshot,
  ScreenshotAnnotation,
  Step,
  StepList,
  Tab,
  Tabs,
  WorkedExample,
};

export { ALLOWED_COMPONENT_NAMES } from "@/lib/wiki/component-vocabulary";
