/**
 * The renderer for the locked component vocabulary inside
 * `.codewiki/*.mdx` pages, passed to next-mdx-remote. The vocabulary and each
 * component's props are declared once in `@/lib/wiki/page/component-vocabulary`;
 * this map must render every name declared there, which `tsc` enforces.
 */

import type { ComponentType } from "react";
import type { VocabularyComponentName } from "@/lib/wiki/page/component-vocabulary";
import { AtAGlance } from "./AtAGlance";
import { Citation } from "./Citation";
import { CodeEmbed } from "./CodeEmbed";
import { CrossLink } from "./CrossLink";
import { DataShape } from "./DataShape";
import { H2 } from "./Heading";
import { Mermaid } from "./Mermaid";
import { Note } from "./Note";
import { Screenshot, ScreenshotAnnotation } from "./Screenshot";
import { StateChart } from "./StateChart";
import { Step, StepList } from "./Step";
import { Tab, Tabs } from "./Tabs";
import { WorkedExample } from "./WorkedExample";
import type { MdxProps } from "./props";

export { type CitationRef, CitationProvider } from "./Citation";
export { CrossLinkProvider } from "./CrossLink";

type VocabularyRenderers = {
  readonly [N in VocabularyComponentName]: ComponentType<MdxProps<N>>;
};

export const MDX_COMPONENTS = {
  AtAGlance,
  Citation,
  CodeEmbed,
  CrossLink,
  DataShape,
  Mermaid,
  Note,
  Screenshot,
  ScreenshotAnnotation,
  StateChart,
  Step,
  StepList,
  Tab,
  Tabs,
  WorkedExample,
  // Not vocabulary — a rendering override for a base element, so `##` headings
  // carry an id the "On this page" rail can link to (AUD-011). Adding one of
  // these does not widen what a page may hold; READABLE_COMPONENT_NAMES is
  // still the vocabulary.
  h2: H2,
} satisfies VocabularyRenderers & { h2: typeof H2 };
