import type { ComponentType } from "react";
import { ALLOWED_COMPONENT_NAMES } from "./component-vocabulary";
import { compilePageWithComponents } from "./compile-core";

const StubComponent = () => null;
const VALIDATION_COMPONENTS = Object.fromEntries(
  ALLOWED_COMPONENT_NAMES.map((name) => [name, StubComponent]),
) as Record<string, ComponentType<Record<string, unknown>>>;

/** Run the MDX/frontmatter compile gate without importing the browser UI. */
export async function validatePageCompiles(source: string): Promise<void> {
  await compilePageWithComponents(source, VALIDATION_COMPONENTS);
}
