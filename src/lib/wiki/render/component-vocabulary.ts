/**
 * The locked MDX component vocabulary shared by validation and rendering.
 *
 * Keep this module free of React/component imports: the headless MCP server
 * needs the names for validation, but must not pull browser-only UI libraries
 * (Mermaid, Lucide, etc.) into its startup bundle.
 */
export const ALLOWED_COMPONENT_NAMES = [
  "AtAGlance",
  "Citation",
  "CodeEmbed",
  "CrossLink",
  "DataShape",
  "Mermaid",
  "Note",
  "Screenshot",
  "ScreenshotAnnotation",
  "Step",
  "StepList",
  "Tab",
  "Tabs",
  "WorkedExample",
] as const;

export type VocabularyComponentName = (typeof ALLOWED_COMPONENT_NAMES)[number];
export type VocabularyComponentProps = Readonly<Record<string, unknown>>;

const NOTE_TYPES = new Set(["info", "warning", "tip", "danger"]);

function label(name: string): string {
  return `<${name}>`;
}

function requiredString(
  name: string,
  props: VocabularyComponentProps,
  prop: string,
): string[] {
  const value = props[prop];
  if (value === undefined || value === null) {
    return [`${label(name)}: missing required "${prop}" attribute.`];
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return [`${label(name)}: "${prop}" must be a non-empty string.`];
  }
  return [];
}

function optionalString(
  name: string,
  props: VocabularyComponentProps,
  prop: string,
): string[] {
  const value = props[prop];
  if (value === undefined) return [];
  return typeof value === "string"
    ? []
    : [`${label(name)}: "${prop}" must be a string when provided.`];
}

function optionalFiniteNumber(
  name: string,
  props: VocabularyComponentProps,
  prop: string,
  range?: { min: number; max: number },
): string[] {
  const value = props[prop];
  if (value === undefined) return [];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return [`${label(name)}: "${prop}" must be a finite number when provided.`];
  }
  if (range && (value < range.min || value > range.max)) {
    return [
      `${label(name)}: "${prop}" must be between ${range.min} and ${range.max}.`,
    ];
  }
  return [];
}

function requiredFiniteNumber(
  name: string,
  props: VocabularyComponentProps,
  prop: string,
): string[] {
  const value = props[prop];
  if (value === undefined || value === null) {
    return [`${label(name)}: missing required "${prop}" attribute.`];
  }
  return typeof value === "number" && Number.isFinite(value)
    ? []
    : [`${label(name)}: "${prop}" must be a finite number.`];
}

function requiredChildren(name: string, props: VocabularyComponentProps): string[] {
  return props.children === undefined || props.children === null
    ? [`${label(name)}: missing required content.`]
    : [];
}

function validateAnnotations(
  name: string,
  annotations: unknown,
): string[] {
  if (!Array.isArray(annotations)) {
    return [`${label(name)}: "annotations" must be an array when provided.`];
  }
  const errors: string[] = [];
  annotations.forEach((annotation, index) => {
    if (!annotation || typeof annotation !== "object") {
      errors.push(`${label(name)}: annotation #${index + 1} must be an object.`);
      return;
    }
    const props = annotation as VocabularyComponentProps;
    for (const prop of ["x", "y"] as const) {
      errors.push(
        ...requiredFiniteNumber(`${name} annotation #${index + 1}`, props, prop),
      );
      const value = props[prop];
      if (typeof value === "number" && (value < 0 || value > 100)) {
        errors.push(
          `${label(`${name} annotation #${index + 1}`)}: "${prop}" must be between 0 and 100.`,
        );
      }
    }
    for (const prop of ["w", "h"] as const) {
      errors.push(
        ...optionalFiniteNumber(`${name} annotation #${index + 1}`, props, prop, {
          min: 0,
          max: 100,
        }),
      );
    }
    errors.push(...requiredString(`${name} annotation #${index + 1}`, props, "marker"));
    errors.push(...requiredString(`${name} annotation #${index + 1}`, props, "label"));
  });
  return errors;
}

/**
 * Validate the runtime props for one vocabulary component. MDX compilation
 * checks syntax and tag names, but JSX props are otherwise untyped at the
 * authored-file boundary. Keeping these contracts here lets the renderability
 * gate, generation, drift sweep, and reader preflight agree before a real
 * component ever receives malformed props.
 */
export function validateComponentProps(
  name: string,
  props: VocabularyComponentProps,
): string[] {
  const errors: string[] = [];

  switch (name) {
    case "AtAGlance":
      errors.push(...requiredString(name, props, "purpose"));
      for (const prop of ["inputs", "outputs", "guarantees", "boundary"]) {
        errors.push(...optionalString(name, props, prop));
      }
      break;
    case "Citation": {
      errors.push(...requiredString(name, props, "path"));
      errors.push(...optionalString(name, props, "symbol"));
      const lines = props.lines;
      if (lines !== undefined) {
        const valid =
          Array.isArray(lines) &&
          lines.length === 2 &&
          lines.every(
            (line) => typeof line === "number" && Number.isInteger(line) && line >= 0,
          );
        if (!valid) {
          errors.push(
            `${label(name)}: "lines" must be a two-number array expression (e.g. lines={[12, 40]}).`,
          );
        }
      }
      if (
        typeof props.symbol === "string" &&
        props.symbol.trim().length > 0 &&
        props.lines !== undefined
      ) {
        errors.push(
          `${label(name)}: cite either a symbol or a line range, not both — a Reference is symbol-anchored or a lines fallback.`,
        );
      }
      break;
    }
    case "CodeEmbed":
      errors.push(...requiredString(name, props, "path"));
      for (const prop of ["symbol", "language", "code"]) {
        errors.push(...optionalString(name, props, prop));
      }
      if (props.highlight !== undefined) {
        if (
          !Array.isArray(props.highlight) ||
          !props.highlight.every(
            (line) => typeof line === "number" && Number.isInteger(line) && line > 0,
          )
        ) {
          errors.push(`${label(name)}: "highlight" must be an array of positive integers.`);
        }
      }
      break;
    case "CrossLink":
      errors.push(...requiredString(name, props, "page"));
      errors.push(...optionalString(name, props, "id"));
      break;
    case "DataShape":
      errors.push(...requiredString(name, props, "name"));
      errors.push(...optionalString(name, props, "description"));
      errors.push(...requiredChildren(name, props));
      break;
    case "Mermaid":
      if (typeof props.chart !== "string" || props.chart.trim().length === 0) {
        errors.push(
          `${label(name)}: Empty or non-string \`chart\` prop. Pass the diagram as a JSX expression with a template literal: chart={\`sequenceDiagram\\n  ...\`}.`,
        );
      }
      errors.push(...optionalString(name, props, "title"));
      errors.push(...optionalString(name, props, "caption"));
      break;
    case "Note":
      if (props.type !== undefined) {
        if (typeof props.type !== "string" || !NOTE_TYPES.has(props.type)) {
          errors.push(
            `${label(name)}: "type" must be one of info, warning, tip, or danger.`,
          );
        }
      }
      errors.push(...optionalString(name, props, "title"));
      errors.push(...requiredChildren(name, props));
      break;
    case "Screenshot":
      errors.push(...requiredString(name, props, "src"));
      errors.push(...requiredString(name, props, "alt"));
      errors.push(...optionalString(name, props, "caption"));
      errors.push(...optionalString(name, props, "aspectRatio"));
      errors.push(...optionalFiniteNumber(name, props, "width"));
      errors.push(...optionalFiniteNumber(name, props, "height"));
      for (const prop of ["width", "height"] as const) {
        const value = props[prop];
        if (typeof value === "number" && value <= 0) {
          errors.push(`${label(name)}: "${prop}" must be positive.`);
        }
      }
      if (props.annotations !== undefined) {
        errors.push(...validateAnnotations(name, props.annotations));
      }
      break;
    case "ScreenshotAnnotation":
      for (const prop of ["x", "y"] as const) {
        errors.push(...requiredFiniteNumber(name, props, prop));
        const value = props[prop];
        if (typeof value === "number" && (value < 0 || value > 100)) {
          errors.push(`${label(name)}: "${prop}" must be between 0 and 100.`);
        }
      }
      for (const prop of ["w", "h"] as const) {
        errors.push(...optionalFiniteNumber(name, props, prop, { min: 0, max: 100 }));
      }
      errors.push(...requiredString(name, props, "marker"));
      errors.push(...requiredString(name, props, "label"));
      break;
    case "Step":
      errors.push(...requiredFiniteNumber(name, props, "number"));
      if (typeof props.number === "number" && (!Number.isInteger(props.number) || props.number <= 0)) {
        errors.push(`${label(name)}: "number" must be a positive integer.`);
      }
      errors.push(...requiredString(name, props, "title"));
      errors.push(...requiredChildren(name, props));
      break;
    case "StepList":
      errors.push(...requiredChildren(name, props));
      break;
    case "Tab":
      errors.push(...requiredString(name, props, "id"));
      errors.push(...requiredString(name, props, "label"));
      errors.push(...requiredChildren(name, props));
      break;
    case "Tabs":
      break;
    case "WorkedExample":
      errors.push(...requiredString(name, props, "title"));
      errors.push(...optionalString(name, props, "takeaway"));
      errors.push(...requiredChildren(name, props));
      break;
    default:
      break;
  }

  return errors;
}
