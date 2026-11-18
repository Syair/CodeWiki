import { afterEach, describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { compilePageWithComponents } from "@/lib/wiki/page/compile-core";
import {
  FORGED_CHART_BODIES,
  FORGED_TASK,
  stateChartBody,
  stateChartPage,
  VALID_MODEL,
} from "@/test/state-chart-page";
import { MDX_COMPONENTS } from "./index";
import { StateChart } from "./StateChart";

/** The Page as the reader compiles it: the real components, the one compile. */
const compiled = (body?: string) => compilePageWithComponents(stateChartPage(body), MDX_COMPONENTS);

describe("StateChart in the reader", () => {
  it("renders the chart's states, transition table and limits from the one model", async () => {
    render((await compiled()).content);

    const chart = screen.getByRole("region", { name: "Sign in to the app" });
    expect(within(chart).getByText("Visitor")).toBeInTheDocument();

    const states = within(chart).getAllByRole("list")[0];
    expect(within(states).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "The sign-in form is shownInitial",
      "A spinner replaces the buttonWaiting",
      "The dashboard is shownFinal",
    ]);

    const table = within(chart).getByRole("table", { name: "Transitions of Sign in to the app" });
    expect(
      within(table).getAllByRole("columnheader").map((header) => header.textContent),
    ).toEqual(["From", "Event", "Guard", "To", "Visible effect", "Evidence"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent)),
    ).toEqual([
      [
        "The sign-in form is shown",
        "Submits the form",
        "Both fields are filled",
        "A spinner replaces the button",
        "Button -> spinner, and the fields lock",
        "src/auth.ts#login",
      ],
      [
        "A spinner replaces the button",
        "The app accepts the credentials",
        "None",
        "The dashboard is shown",
        "The dashboard replaces the form",
        "src/auth.ts#loginsrc/auth.ts#logout",
      ],
      [
        "A spinner replaces the button",
        "The app rejects the credentials",
        "None",
        "The sign-in form is shown",
        "An error appears above the form",
        "src/auth.ts#login",
      ],
    ]);

    // Each evidence key is a control that opens the source it names.
    expect(
      within(rows[1]).getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Open the source of src/auth.ts#login", "Open the source of src/auth.ts#logout"]);

    expect(
      within(chart).getByText("What the visitor sees when the network drops mid-check."),
    ).toBeInTheDocument();
    expect(within(chart).getByText("Single sign-on.")).toBeInTheDocument();
    expect(within(chart).getByText("None recorded.")).toBeInTheDocument();
  });

  it("renders exactly what the component renders for the model the gate read", async () => {
    const page = await compiled();
    expect(page.stateCharts).toHaveLength(1);
    expect(renderToStaticMarkup(page.content)).toContain(
      renderToStaticMarkup(<StateChart model={page.stateCharts[0]} />),
    );
  });

  describe("a model the gate did not read", () => {
    it.each(FORGED_CHART_BODIES)("is never rendered: %s", async (_what, body) => {
      let html = "";
      const rendering = compiled(body).then(({ content }) => {
        html = renderToStaticMarkup(content);
      });
      await expect(rendering).rejects.toThrow();
      expect(html).not.toContain(FORGED_TASK);
    });

    it("refuses a Page that assigns to the shared component map, which stays as it was", async () => {
      const body = `<Note type="info" title={String(props.components.StateChart = () => "replaced")}>x</Note>\n\n${stateChartBody()}`;

      await expect(compiled(body)).rejects.toThrow(/title holds a function call/);
      expect(MDX_COMPONENTS.StateChart).toBe(StateChart);
    });
  });

  describe("an executable expression", () => {
    const PROBE = "__stateChartReaderProbe";
    afterEach(() => {
      delete (globalThis as Record<string, unknown>)[PROBE];
    });

    it("is refused before anything renders, and never runs", async () => {
      let calls = 0;
      (globalThis as Record<string, unknown>)[PROBE] = () => {
        calls += 1;
        return "Visitor";
      };

      // The probe sees an execution: next-mdx-remote runs a compiled Page
      // through the Function constructor, as this does.
      expect(Reflect.construct(Function, [`return ${PROBE}()`])()).toBe("Visitor");
      expect(calls).toBe(1);

      await expect(compiled(`<Note title={${PROBE}()}>Checked.</Note>\n`)).rejects.toThrow(
        /title holds a function call/,
      );

      const body = stateChartBody(`model={${VALID_MODEL.replace('"Visitor"', `${PROBE}()`)}}`);
      await expect(compiled(body)).rejects.toThrow(/model\.actor holds a function call/);
      expect(calls).toBe(1);
    });
  });
});
