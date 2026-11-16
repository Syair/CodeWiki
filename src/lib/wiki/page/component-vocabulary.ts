/**
 * The locked MDX component vocabulary, declared once.
 *
 * Each component's authored-prop contract is one descriptor below. From it
 * derive: the names a Page may hold and the names a writer may produce,
 * `validateComponentProps` (the renderability gate, generation, the drift
 * sweep and the reader preflight), the React prop types of `@/components/mdx`
 * (`AuthoredProps`), and the authoring guide's component table. Changing a
 * contract here is changing the page-format API every generated Page already
 * relies on.
 *
 * Keep this module free of runtime imports: the headless MCP server needs the
 * vocabulary for validation, but must not pull React or browser-only UI
 * libraries (Mermaid, Lucide, etc.) into its startup bundle.
 */

import type { StateChartModel } from "./state-chart";

/** How a finite number is further constrained, each with its own wording. */
type NumberConstraint =
  | { readonly between: readonly [min: number, max: number] }
  | "positive"
  | "positive integer";

type PropRule<Name extends string = string> =
  | {
      readonly kind: "text";
      readonly required: boolean;
      /** One message for missing and invalid alike (Mermaid's `chart`). */
      readonly invalid?: string;
    }
  | { readonly kind: "choice"; readonly required: false; readonly values: readonly string[] }
  | { readonly kind: "number"; readonly required: boolean; readonly constraint?: NumberConstraint }
  /** A `[start, end]` pair of non-negative integers (Citation's `lines`). */
  | { readonly kind: "line range"; readonly required: false }
  /** An array of positive integers (CodeEmbed's `highlight`). */
  | { readonly kind: "line numbers"; readonly required: false }
  /** An array of another component's props, validated as that component. */
  | {
      readonly kind: "list";
      readonly required: false;
      readonly of: Name;
      readonly item: string;
    }
  /**
   * A State chart model. It is read from the MDX tree and judged before the
   * Page compiles (`state-chart-gate.ts`), because its rules reach other
   * components on the Page, and the compile hands a renderer no other model
   * (`compile-core.tsx`); no prop is checked a second time here.
   */
  | { readonly kind: "state chart"; readonly required: true };

/**
 * The guide's table row: a component shows its own form, or shares the row of
 * the component it is written inside (Step in StepList's), or is withheld.
 *
 * A withheld component is render-only: a Page on disk may hold it and the
 * reader renders it, but no Agent is told it exists and no write path accepts
 * it. The two go together, since a writer taught a component must be able to
 * publish it, so the one field decides both and neither can be set without the
 * other.
 */
type GuideRow<Name extends string = string> =
  | { readonly form: string }
  | { readonly shownWith: Name }
  | { readonly withheld: true };

type ComponentContract<Name extends string = string> = {
  readonly props: Readonly<Record<string, PropRule<Name>>>;
  /** Content between the tags. Absent: none is expected. */
  readonly children?: "required" | "optional";
  /** Cross-prop rules, run after the props; each returns unlabelled messages. */
  readonly refine?: (props: VocabularyComponentProps) => string[];
  readonly guide: GuideRow<Name>;
};

/** Checks every component a contract refers to (`of`, `shownWith`) is itself
 * declared, so a contract cannot point outside the vocabulary. */
function defineVocabulary<
  const C extends { readonly [N in keyof C]: ComponentContract<Extract<keyof C, string>> },
>(contracts: C): C {
  return contracts;
}

type VocabularyComponentProps = Readonly<Record<string, unknown>>;

const text = { kind: "text", required: true } as const;
const optionalText = { kind: "text", required: false } as const;

export const NOTE_TYPES = ["info", "warning", "tip", "danger"] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

/**
 * Declaration order is the authoring guide's table order; the names are
 * listed sorted (`READABLE_COMPONENT_NAMES`, `AUTHORABLE_COMPONENT_NAMES`).
 */
const CONTRACTS = defineVocabulary({
  AtAGlance: {
    props: {
      purpose: text,
      inputs: optionalText,
      outputs: optionalText,
      guarantees: optionalText,
      boundary: optionalText,
    },
    guide: {
      form: `\`<AtAGlance purpose="..." inputs="..." outputs="..." guarantees="..." boundary="..." />\``,
    },
  },
  Citation: {
    props: {
      path: text,
      symbol: optionalText,
      lines: { kind: "line range", required: false },
    },
    // A Reference is symbol-anchored or a lines fallback, never both.
    refine: (props) =>
      typeof props.symbol === "string" &&
      props.symbol.trim().length > 0 &&
      props.lines !== undefined
        ? [
            "cite either a symbol or a line range, not both — a Reference is symbol-anchored or a lines fallback.",
          ]
        : [],
    guide: { form: `\`<Citation path="src/x.ts" symbol="foo" />\`` },
  },
  CrossLink: {
    props: { page: text, id: optionalText },
    guide: { form: `\`<CrossLink page="Other Page Title" />\`` },
  },
  DataShape: {
    props: { name: text, description: optionalText },
    children: "required",
    guide: {
      form: `\`<DataShape name="Result" description="...">markdown field table</DataShape>\``,
    },
  },
  Mermaid: {
    props: {
      chart: {
        kind: "text",
        required: true,
        invalid:
          "Empty or non-string `chart` prop. Pass the diagram as a JSX expression with a template literal: chart={`sequenceDiagram\\n  ...`}.",
      },
      title: optionalText,
      caption: optionalText,
    },
    guide: {
      form: `\`<Mermaid title="..." caption="..." chart={\\\`sequenceDiagram\\n  A->>B: msg\\\`} />\` — pass the chart in braces as a **template literal** (backticks) with no \`\${...}\` in it. Do NOT use a double-quoted string with literal newlines inside the attribute.`,
    },
  },
  Note: {
    props: {
      type: { kind: "choice", required: false, values: NOTE_TYPES },
      title: optionalText,
    },
    children: "required",
    guide: { form: `\`<Note type="info|warning|tip|danger" title="...">prose</Note>\`` },
  },
  StepList: {
    props: {},
    children: "required",
    guide: {
      form: `\`<StepList><Step number={1} title="...">prose</Step></StepList>\``,
    },
  },
  Step: {
    props: {
      number: { kind: "number", required: true, constraint: "positive integer" },
      title: text,
    },
    children: "required",
    guide: { shownWith: "StepList" },
  },
  Screenshot: {
    props: {
      src: text,
      alt: text,
      caption: optionalText,
      aspectRatio: optionalText,
      width: { kind: "number", required: false, constraint: "positive" },
      height: { kind: "number", required: false, constraint: "positive" },
      annotations: {
        kind: "list",
        required: false,
        of: "ScreenshotAnnotation",
        item: "annotation",
      },
    },
    children: "optional",
    guide: {
      form: `\`<Screenshot src="/img.png" alt="..." width={1200} height={750}><ScreenshotAnnotation x={50} y={30} marker="1" label="..." /></Screenshot>\` — always pass the image's real \`width\`/\`height\` in pixels so the reader's page does not jump when it loads. If you cannot read the file's dimensions, pass \`aspectRatio="16 / 10"\` instead.`,
    },
  },
  ScreenshotAnnotation: {
    props: {
      x: { kind: "number", required: true, constraint: { between: [0, 100] } },
      y: { kind: "number", required: true, constraint: { between: [0, 100] } },
      w: { kind: "number", required: false, constraint: { between: [0, 100] } },
      h: { kind: "number", required: false, constraint: { between: [0, 100] } },
      marker: text,
      label: text,
    },
    guide: { shownWith: "Screenshot" },
  },
  CodeEmbed: {
    props: {
      path: text,
      symbol: optionalText,
      language: optionalText,
      code: optionalText,
      highlight: { kind: "line numbers", required: false },
    },
    children: "optional",
    guide: {
      form: `\`<CodeEmbed path="src/x.ts" symbol="foo">{\\\`const x = 1;\\\`}</CodeEmbed>\` (the source in braces, as one template literal)`,
    },
  },
  Tabs: {
    props: {},
    children: "optional",
    guide: {
      form: `\`<Tabs><Tab id="a" label="A">...</Tab><Tab id="b" label="B">...</Tab></Tabs>\``,
    },
  },
  Tab: {
    props: { id: text, label: text },
    children: "required",
    guide: { shownWith: "Tabs" },
  },
  WorkedExample: {
    props: { title: text, takeaway: optionalText },
    children: "required",
    guide: {
      form: `\`<WorkedExample title="..." takeaway="...">markdown walkthrough</WorkedExample>\``,
    },
  },
  StateChart: {
    props: { model: { kind: "state chart", required: true } },
    // Withheld until every write path that can carry a State chart runs the
    // State chart gate (Feature map M3). Opening it is replacing this with a
    // `form`, which teaches Agents the component and lifts the write refusal.
    guide: { withheld: true },
  },
});

type ComponentName = keyof typeof CONTRACTS;
export type VocabularyComponentName = ComponentName;

/** Every component a Page on disk may hold, which the reader renders. */
export const READABLE_COMPONENT_NAMES: readonly VocabularyComponentName[] = (
  Object.keys(CONTRACTS) as VocabularyComponentName[]
).sort();

/**
 * The components a writer may produce: what an Agent is told about and the
 * only ones a write path accepts. Anything an Agent reads (a prompt, the
 * guide, an error it retries on) lists these and never the readable set.
 */
export const AUTHORABLE_COMPONENT_NAMES: readonly VocabularyComponentName[] =
  READABLE_COMPONENT_NAMES.filter(
    (name) => !("withheld" in (CONTRACTS[name] as ComponentContract).guide),
  );

type Contract<N extends ComponentName> = (typeof CONTRACTS)[N];
type Rules<N extends ComponentName> = Contract<N>["props"];

type RuleValue<R> = R extends { kind: "text" }
  ? string
  : R extends { kind: "choice"; values: readonly (infer V)[] }
    ? V
    : R extends { kind: "number" }
      ? number
      : R extends { kind: "line range" }
        ? [number, number]
        : R extends { kind: "line numbers" }
          ? number[]
          : R extends { kind: "list"; of: infer Of extends ComponentName }
            ? AuthoredProps<Of>[]
            : R extends { kind: "state chart" }
              ? StateChartModel
              : never;

type Simplify<T> = { [K in keyof T]: T[K] };

/**
 * The authored props of one component, as the contract above accepts them —
 * what `@/components/mdx` types its components with. Children are left to the
 * renderer (`ChildrenOf`), since their type is React's.
 */
export type AuthoredProps<N extends ComponentName> = Simplify<
  {
    -readonly [K in keyof Rules<N> as Rules<N>[K] extends { required: true }
      ? K
      : never]: RuleValue<Rules<N>[K]>;
  } & {
    -readonly [K in keyof Rules<N> as Rules<N>[K] extends { required: true }
      ? never
      : K]?: RuleValue<Rules<N>[K]>;
  }
>;

/** Whether the component takes content between its tags. */
export type ChildrenOf<N extends ComponentName> = Contract<N> extends {
  children: infer C;
}
  ? C
  : "none";

function label(name: string): string {
  return `<${name}>`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function oneOf(values: readonly string[]): string {
  return values.length > 1
    ? `${values.slice(0, -1).join(", ")}, or ${values[values.length - 1]}`
    : values.join("");
}

function constraintError(value: number, constraint: NumberConstraint): string | null {
  if (constraint === "positive") return value <= 0 ? "must be positive." : null;
  if (constraint === "positive integer") {
    return !Number.isInteger(value) || value <= 0 ? "must be a positive integer." : null;
  }
  const [min, max] = constraint.between;
  return value < min || value > max ? `must be between ${min} and ${max}.` : null;
}

/** Unlabelled messages for one prop; `[]` when it satisfies its rule. */
function checkProp(
  owner: string,
  prop: string,
  rule: PropRule,
  value: unknown,
): string[] {
  const at = label(owner);
  if (rule.kind === "text" && rule.invalid !== undefined) {
    return typeof value === "string" && value.trim().length > 0
      ? []
      : [`${at}: ${rule.invalid}`];
  }
  if (value === undefined || (rule.required && value === null)) {
    return rule.required ? [`${at}: missing required "${prop}" attribute.`] : [];
  }
  switch (rule.kind) {
    case "text":
      if (rule.required) {
        return typeof value === "string" && value.trim().length > 0
          ? []
          : [`${at}: "${prop}" must be a non-empty string.`];
      }
      return typeof value === "string"
        ? []
        : [`${at}: "${prop}" must be a string when provided.`];
    case "choice":
      return typeof value === "string" && rule.values.includes(value)
        ? []
        : [`${at}: "${prop}" must be one of ${oneOf(rule.values)}.`];
    case "number": {
      // A non-finite number reports only that: its constraint cannot hold.
      if (!isFiniteNumber(value)) {
        return [
          rule.required
            ? `${at}: "${prop}" must be a finite number.`
            : `${at}: "${prop}" must be a finite number when provided.`,
        ];
      }
      const error = rule.constraint && constraintError(value, rule.constraint);
      return error ? [`${at}: "${prop}" ${error}`] : [];
    }
    case "line range":
      return Array.isArray(value) &&
        value.length === 2 &&
        value.every((line) => typeof line === "number" && Number.isInteger(line) && line >= 0)
        ? []
        : [
            `${at}: "${prop}" must be a two-number array expression (e.g. ${prop}={[12, 40]}).`,
          ];
    case "line numbers":
      return Array.isArray(value) &&
        value.every((line) => typeof line === "number" && Number.isInteger(line) && line > 0)
        ? []
        : [`${at}: "${prop}" must be an array of positive integers.`];
    case "list": {
      if (!Array.isArray(value)) return [`${at}: "${prop}" must be an array when provided.`];
      return value.flatMap((entry: unknown, index) => {
        const item = `${rule.item} #${index + 1}`;
        return entry && typeof entry === "object"
          ? validateContract(`${owner} ${item}`, CONTRACTS[rule.of as ComponentName], entry as VocabularyComponentProps)
          : [`${at}: ${item} must be an object.`];
      });
    }
    case "state chart":
      return [];
  }
}

function validateContract(
  owner: string,
  contract: ComponentContract,
  props: VocabularyComponentProps,
): string[] {
  const errors = Object.entries(contract.props).flatMap(([prop, rule]) =>
    checkProp(owner, prop, rule, props[prop]),
  );
  if (contract.refine) {
    errors.push(...contract.refine(props).map((message) => `${label(owner)}: ${message}`));
  }
  if (contract.children === "required" && (props.children === undefined || props.children === null)) {
    errors.push(`${label(owner)}: missing required content.`);
  }
  return errors;
}

function isVocabularyName(name: string): name is VocabularyComponentName {
  return Object.hasOwn(CONTRACTS, name);
}

/**
 * Validate the runtime props for one vocabulary component. MDX compilation
 * checks syntax and tag names, but JSX props are otherwise untyped at the
 * authored-file boundary. Checking them against the contracts here lets the
 * renderability gate, generation, drift sweep, and reader preflight agree
 * before a real component ever receives malformed props. A name outside the
 * vocabulary has no contract; the tag-name scan rejects it.
 */
export function validateComponentProps(
  name: string,
  props: VocabularyComponentProps,
): string[] {
  return isVocabularyName(name) ? validateContract(name, CONTRACTS[name], props) : [];
}

/** The authoring guide's component table, one row per component written on
 * its own (a component written inside another shares that one's row, and a
 * withheld one has none). */
export function componentReferenceTable(): string {
  const entries = Object.entries(CONTRACTS) as [ComponentName, ComponentContract][];
  const rows = entries.flatMap(([name, contract]) => {
    if (!("form" in contract.guide)) return [];
    const shown = entries
      .filter(([, other]) => "shownWith" in other.guide && other.guide.shownWith === name)
      .map(([other]) => other);
    return [`| ${[name, ...shown].join(" / ")} | ${contract.guide.form} |`];
  });
  return ["| Component | Form |", "| --- | --- |", ...rows].join("\n");
}
