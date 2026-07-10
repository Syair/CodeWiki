/**
 * The locked component vocabulary available inside `.codewiki/*.mdx` pages.
 *
 * This map is passed to next-mdx-remote's renderer. Adding a new component
 * is an ADR-level decision (see ADR-0004) — every page already generated
 * must keep working with the resulting vocabulary.
 */

import type { ComponentType } from "react";
import { Citation } from "./Citation";
import { CodeEmbed } from "./CodeEmbed";
import { CrossLink } from "./CrossLink";
import { Mermaid } from "./Mermaid";
import { Note } from "./Note";
import { Screenshot, ScreenshotAnnotation } from "./Screenshot";
import { Step, StepList } from "./Step";
import { Tab, Tabs } from "./Tabs";

export { Citation, type CitationRef, CitationProvider } from "./Citation";
export { CodeEmbed } from "./CodeEmbed";
export { CrossLink, CrossLinkProvider } from "./CrossLink";
export { Mermaid } from "./Mermaid";
export { Note } from "./Note";
export { Screenshot, ScreenshotAnnotation, type Annotation } from "./Screenshot";
export { Step, StepList } from "./Step";
export { Tab, Tabs } from "./Tabs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const MDX_COMPONENTS: Record<string, ComponentType<any>> = {
  Citation,
  CodeEmbed,
  CrossLink,
  Mermaid,
  Note,
  Screenshot,
  ScreenshotAnnotation,
  Step,
  StepList,
  Tab,
  Tabs,
};

export { ALLOWED_COMPONENT_NAMES } from "@/lib/wiki/component-vocabulary";
