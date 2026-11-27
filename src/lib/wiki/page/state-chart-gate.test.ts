import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FORGED_CHART_BODIES,
  stateChartBody,
  stateChartPage,
  VALID_MODEL,
  withModel,
} from "@/test/state-chart-page";
import { compilePageWithComponents, locatePageStateCharts } from "./compile-core";
import { COMPONENT_NAMES } from "./component-vocabulary";
import { checkPageRenderability } from "./renderability";
import type { StateChartModel } from "./state-chart";

/** The errors the renderability gate reports for a Page with this body, joined. */
async function refusal(body: string): Promise<string> {
  const result = await checkPageRenderability(stateChartPage(body));
  return result.ok ? "" : result.errors.join("\n");
}

describe("the State chart gate", () => {
  it("accepts a valid chart", async () => {
    await expect(checkPageRenderability(stateChartPage())).resolves.toMatchObject({ ok: true });
  });

  it("accepts a chart in a file with Windows line endings", async () => {
    const source = stateChartPage().replace(/\n/g, "\r\n");
    await expect(checkPageRenderability(source)).resolves.toMatchObject({ ok: true });
  });

  it("accepts evidence from a line-range and a whole-file Citation", async () => {
    const body =
      'Config lives in <Citation path="app.config.ts" lines={[3, 9]} /> and <Citation path="README.md" />.\n\n' +
      stateChartBody(
        `model={${VALID_MODEL.replaceAll('"src/auth.ts#login"', '"app.config.ts#L3-9", "README.md"')}}`,
      );
    expect(await refusal(body)).toBe("");
  });

  describe("an executable expression", () => {
    const PROBE = "__stateChartProbe";
    let calls: number;

    beforeEach(() => {
      calls = 0;
      (globalThis as Record<string, unknown>)[PROBE] = () => {
        calls += 1;
        return "probed";
      };
    });
    afterEach(() => {
      delete (globalThis as Record<string, unknown>)[PROBE];
    });

    it("would be seen by the probe: code built the way a compiled Page is reaches it", () => {
      // next-mdx-remote runs a compiled Page through the Function constructor.
      expect(Reflect.construct(Function, [`return ${PROBE}()`])()).toBe("probed");
      expect(calls).toBe(1);
    });

    it("is refused and never runs in another component's attribute", async () => {
      const result = await checkPageRenderability(
        stateChartPage(`<Note title={${PROBE}()}>Checked.</Note>\n`),
      );
      expect(result.ok).toBe(false);
      expect(calls).toBe(0);
    });

    it.each([
      ["as the whole model", `model={${PROBE}()}`],
      ["inside the model", `model={${VALID_MODEL.replace('"Visitor"', `${PROBE}()`)}}`],
      ["in a second model attribute", `model={${VALID_MODEL}} model={${PROBE}()}`],
      ["in another attribute", `model={${VALID_MODEL}} title={${PROBE}()}`],
      ["in a spread attribute", `model={${VALID_MODEL}} {...${PROBE}()}`],
    ])("is refused and never runs %s", async (_where, attributes) => {
      const message = await refusal(stateChartBody(attributes));
      expect(message).toContain("<StateChart>");
      expect(calls).toBe(0);
    });

    it("is refused and never runs as content between the tags", async () => {
      const body = stateChartBody().replace("\n/>", `\n>{${PROBE}()}</StateChart>`);
      expect(await refusal(body)).not.toBe("");
      expect(calls).toBe(0);
    });
  });

  it.each([
    ["an identifier", '"Visitor"', "visitor", "an identifier"],
    ["a function call", '"Visitor"', 'String("Visitor")', "a function call"],
    ["a property access", '"Visitor"', "actors.visitor", "a property access"],
    ["a spread", 'actor: "Visitor"', "...defaults", "a spread"],
    ["a template literal with an expression", '"Visitor"', "`Visitor ${1}`", "a template literal with an expression"],
    ["a function", '"Visitor"', '() => "Visitor"', "a function"],
    ["a shorthand property", 'actor: "Visitor"', "actor", "an identifier"],
    ["a computed key", 'actor: "Visitor"', '["actor"]: "Visitor"', "a computed key"],
    ["a prototype", 'actor: "Visitor"', 'actor: "Visitor", __proto__: {}', "a prototype"],
  ])("refuses %s as not static data", async (_kind, find, replacement, named) => {
    const message = await refusal(withModel(find, replacement));
    expect(message).toContain(named);
    expect(message).toContain("not static data");
  });

  it("reads a template literal with no expression as the string it is", async () => {
    expect(await refusal(withModel('"Visitor"', "`Visitor`"))).toBe("");
  });

  it.each([
    ["a state kind outside the vocabulary", 'kind: "waiting"', 'kind: "loading"', "states[1].kind"],
    ["a missing field", 'effect: "An error appears above the form",', "", "transitions[2].effect"],
    ["a field the model does not have", 'actor: "Visitor"', 'actor: "Visitor", owner: "Web team"', "owner"],
    ["an id that is not a lowercase id", 'id: "checking"', 'id: "Checking In"', "states[1].id"],
    ["a transition with no evidence", 'evidenceKeys: ["src/auth.ts#login", "src/auth.ts#logout"]', "evidenceKeys: []", "transitions[1].evidenceKeys"],
    ["a tag inside a text field", '"Submits the form"', "\"Submits <Citation path='src/auth.ts' />\"", "transitions[0].event"],
  ])("refuses an illegal nested model: %s", async (_case, find, replacement, path) => {
    expect(await refusal(withModel(find, replacement))).toContain(path);
  });

  it.each([
    ["a later version", "version: 1", "version: 2", "the chart has version 2"],
    ["no version", "version: 1,", "", "the chart has no version"],
  ])("refuses %s by naming the version it reads", async (_case, find, replacement, named) => {
    const message = await refusal(withModel(find, replacement));
    expect(message).toContain("reads State chart version 1");
    expect(message).toContain(named);
  });

  it.each([
    ["a transition target", 'to: "signed-in"', 'to: "dashboard"', 'transitions[1].to: no state has the id "dashboard"'],
    ["a transition source", 'from: "form"', 'from: "start"', 'transitions[0].from: no state has the id "start"'],
    ["the initial state", 'initial: "form"', 'initial: "start"', 'initial: no state has the id "start"'],
  ])("refuses a dangling endpoint: %s", async (_case, find, replacement, named) => {
    expect(await refusal(withModel(find, replacement))).toContain(named);
  });

  it("refuses a transition that leaves a final state", async () => {
    const message = await refusal(withModel('from: "form"', 'from: "signed-in"'));
    expect(message).toContain('transitions[0].from: "signed-in" is a final state');
  });

  it.each([
    ["state", 'id: "checking"', 'id: "form"', 'state id "form" is used more than once'],
    ["transition", 'id: "accept"', 'id: "submit"', 'transition id "submit" is used more than once'],
  ])("refuses a duplicate %s id", async (_kind, find, replacement, named) => {
    expect(await refusal(withModel(find, replacement))).toContain(named);
  });

  it("refuses two charts on one Page with the same chart id", async () => {
    const message = await refusal(`${stateChartBody()}\n<StateChart\n  model={${VALID_MODEL}}\n/>\n`);
    expect(message).toContain('<StateChart "sign-in">: another State chart on this Page already has this id');
  });

  it("refuses an evidence key no visible Citation on the Page derives", async () => {
    const message = await refusal(
      withModel('evidenceKeys: ["src/auth.ts#login"]', 'evidenceKeys: ["src/auth.ts#register"]'),
    );
    expect(message).toContain('transitions[0].evidenceKeys: "src/auth.ts#register" is not the key of a visible <Citation>');
    expect(message).toContain("This Page cites: src/auth.ts#login, src/auth.ts#logout.");
  });

  it("does not count a Citation shown as code as evidence", async () => {
    const body =
      'An example: `<Citation path="src/auth.ts" symbol="register" />`.\n\n' +
      withModel('evidenceKeys: ["src/auth.ts#login", "src/auth.ts#logout"]', 'evidenceKeys: ["src/auth.ts#register"]');
    expect(await refusal(body)).toContain('"src/auth.ts#register" is not the key of a visible <Citation>');
  });

  it("refuses a chart written inside another component's attribute, which no tree element holds", async () => {
    const body = "<Note title={<StateChart model={{ version: 1 }} />}>Checked.</Note>\n";
    expect(await refusal(body)).toContain("<StateChart>: it sits inside an expression");
  });

  it("refuses the id-only form the gate leaves behind, when an author writes it", async () => {
    const message = await refusal(`${stateChartBody()}\n<StateChart chart="sign-in" />\n`);
    expect(message).toContain("<StateChart> #2: it takes exactly one attribute, `model`");
  });

  it("reports the State charts a Page holds, read from the tree", async () => {
    const one = await checkPageRenderability(stateChartPage());
    expect(one.ok && one.stateCharts.map((chart) => chart.id)).toEqual(["sign-in"]);

    // A tag shown as code is text, and no chart.
    const none = await checkPageRenderability(
      stateChartPage("Charts are written as `<StateChart model={{}} />`.\n"),
    );
    expect(none.ok && none.stateCharts).toEqual([]);
  });

  describe("a model the gate did not read", () => {
    it.each(FORGED_CHART_BODIES)("makes the Page Malformed: %s", async (_what, body) => {
      await expect(checkPageRenderability(stateChartPage(body))).resolves.toMatchObject({ ok: false });
    });

    it.each([
      ["a property-access tag", 0, "<props.components.StateChart> is not a component name"],
      ["a call in another component's attribute", 2, "children[1] holds a function call"],
    ] as const)("names what is wrong with %s", async (_what, index, named) => {
      expect(await refusal(FORGED_CHART_BODIES[index][1])).toContain(named);
    });
  });

  describe("the model a renderer is handed", () => {
    type Handed = { model: StateChartModel };
    const stubs = (StateChart: (props: Handed) => ReactNode) => ({
      ...Object.fromEntries(
        COMPONENT_NAMES.map((name) => [
          name,
          (props: { children?: ReactNode }) => props.children,
        ]),
      ),
      StateChart,
    });

    it("is the one the gate read, so none of the chart's expression ran", async () => {
      const handed: Handed[] = [];
      const compiled = await compilePageWithComponents(
        stateChartPage(),
        stubs((props) => {
          handed.push(props);
          return null;
        }),
      );
      renderToStaticMarkup(compiled.content);

      // Running the attribute would build a second object, and pass it
      // under `model` to a binding that takes a chart id alone.
      expect(handed).toHaveLength(1);
      expect(Object.keys(handed[0])).toEqual(["model"]);
      expect(handed[0].model).toBe(compiled.stateCharts[0]);
      expect(handed[0].model.id).toBe("sign-in");
    });

    it("is frozen, so the model that was judged stays the model that renders", async () => {
      const compiled = await compilePageWithComponents(stateChartPage(), stubs(() => null));
      const [model] = compiled.stateCharts as StateChartModel[];

      expect(() => model.unknowns.push("forged")).toThrow(TypeError);
      expect(() => {
        model.states[0].label = "forged";
      }).toThrow(TypeError);
      expect(model.unknowns).toEqual(["What the visitor sees when the network drops mid-check."]);
    });
  });

  it.each([
    ["a string attribute", 'model="sign-in"', "`model` must be an object literal in braces"],
    ["no attribute", "", "exactly one attribute"],
    ["a chart inside a sentence", null, "sits inside a line of text"],
  ])("refuses %s", async (_case, attributes, named) => {
    const body =
      attributes === null
        ? "The chart <StateChart model={{ version: 1 }} /> follows.\n"
        : stateChartBody(attributes);
    expect(await refusal(body)).toContain(named);
  });
});

describe("locatePageStateCharts", () => {
  it("gives each chart with the exact text of its element, cut at the tree's offsets", async () => {
    const located = await locatePageStateCharts(stateChartPage());
    if (!located.ok) throw new Error(located.errors.join("\n"));
    expect(located.charts.map(({ model }) => model.id)).toEqual(["sign-in"]);
    expect(located.charts[0]!.text).toBe(`<StateChart\n  model={${VALID_MODEL}}\n/>`);
  });

  it("locates a chart in a file with Windows line endings", async () => {
    const located = await locatePageStateCharts(stateChartPage().replace(/\n/g, "\r\n"));
    if (!located.ok) throw new Error(located.errors.join("\n"));
    expect(located.charts[0]!.text.startsWith("<StateChart")).toBe(true);
    expect(located.charts[0]!.text.endsWith("/>")).toBe(true);
  });

  it("holds no chart for a Page with none, and refuses a chart the gate refuses", async () => {
    await expect(locatePageStateCharts(stateChartPage("Prose only.\n"))).resolves.toEqual({ ok: true, charts: [] });
    await expect(
      locatePageStateCharts(stateChartPage(withModel('initial: "form"', 'initial: "nowhere"'))),
    ).resolves.toMatchObject({ ok: false });
  });
});
