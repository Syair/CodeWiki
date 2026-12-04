import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { layoutFlow } from "@/lib/util/flow-layout";
import type { SystemArrow, SystemDiagram, SystemMember } from "@/lib/wiki/workspace/system-diagram";
import { WorkspaceSystemDiagram } from "./workspace-system-diagram";

const member = (name: string, over: Partial<SystemMember> = {}): SystemMember => ({
  identity: `/repo/${name}`,
  name,
  features: 3,
  mapUrl: `/p/01M7PK86KVDGX0ZMQ0XSJ84VE${name.length}/wiki/features`,
  note: null,
  gap: false,
  ...over,
});

const WEB = member("web");
const API = member("api", { features: 2 });
const WORKER = member("worker", { features: null, mapUrl: null, note: "Its wiki has no Project id, so its Feature map cannot be opened from here." });
const GONE = member("gone", { features: null, mapUrl: null, note: "No longer a registered project.", gap: true });

const HAND_OVER: SystemArrow = {
  kind: "hand-over",
  id: "hand-over:/repo/web>/repo/api",
  from: WEB.identity,
  to: API.identity,
  handOvers: [
    { from: { name: "Log in", url: "/p/x/wiki/features/log-in--1" }, to: { name: "Issue a session", url: "/p/y/wiki/features/issue--2" }, unverified: false },
    { from: { name: "Log in", url: null }, to: { name: "Refund an order", url: null }, unverified: true },
  ],
};
const PACKAGE: SystemArrow = {
  kind: "package",
  id: "package:/repo/worker>/repo/api",
  from: WORKER.identity,
  to: API.identity,
  evidence: [{ manifest: "package.json", packageName: "@shop/api-client", range: "workspace:*", field: "dependencies" }],
};

const CALL: SystemArrow = {
  kind: "api",
  id: "api:/repo/web>/repo/api",
  from: WEB.identity,
  to: API.identity,
  certainty: "guess",
  evidence: [
    {
      call: { path: "/orders/:id", segments: [], method: "GET", absolute: true, file: "src/orders.ts", line: 4, text: "fetch(`https://shop.example/orders/${id}`)" },
      route: { path: "/orders/:id", segments: [], method: "GET", framework: "express", file: "server.js", line: 12 },
      certainty: "guess",
    },
  ],
};

async function diagram(): Promise<SystemDiagram> {
  const members = [WEB, API, WORKER, GONE];
  const arrows = [HAND_OVER, PACKAGE, CALL];
  const labels = { [HAND_OVER.id]: "Issue a session +1", [PACKAGE.id]: "@shop/api-client", [CALL.id]: "GET /orders/:id" };
  const layout = await layoutFlow({
    boxes: members.map((m) => ({ id: m.identity, width: 200, height: 60 })),
    arrows: arrows.map((a) => ({ id: a.id, from: a.from, to: a.to, label: { text: labels[a.id]!, width: 120, height: 18 } })),
  });
  return { members, externals: { count: 2, problem: null }, arrows, layout, labels };
}

afterEach(cleanup);

describe("WorkspaceSystemDiagram", () => {
  it("draws each member as a box that opens its own Feature map, or says why it opens nothing", async () => {
    render(<WorkspaceSystemDiagram diagram={await diagram()} titleId="t" mapUrl="/wiki/workspace/map?w=w1" />);

    const boxes = within(screen.getByRole("list", { name: "Members" }));
    expect(boxes.getByRole("link", { name: /web.*3 Features/ }).getAttribute("href")).toBe(WEB.mapUrl);
    expect(boxes.getByRole("link", { name: /api.*2 Features/ })).toBeTruthy();
    expect(boxes.queryByRole("link", { name: /worker/ })).toBeNull();
    expect(boxes.getByText("no Feature map")).toBeTruthy();
    expect(boxes.getByText("cannot be read")).toBeTruthy();
    const notes = document.querySelector("[data-member-notes]")!;
    expect(notes.textContent).toContain("worker: Its wiki has no Project id");
    expect(notes.textContent).toContain("gone: No longer a registered project.");
    expect(screen.getByRole("link", { name: /every member.s Features on one map/ }).getAttribute("href")).toBe(
      "/wiki/workspace/map?w=w1",
    );
  });

  it("draws a hand-over dashed, a package solid and a guessed API call dotted, and says each as a sentence", async () => {
    render(<WorkspaceSystemDiagram diagram={await diagram()} titleId="t" mapUrl="/wiki/workspace/map?w=w1" />);

    const paths = [...document.querySelectorAll("g[data-flow-arrow]")].map((g) => [
      g.getAttribute("data-arrow-kind"),
      g.querySelector("path")!.getAttribute("stroke-dasharray"),
    ]);
    expect(paths).toEqual([
      ["hand-over", "5 4"],
      ["package", null],
      ["api", "1.5 3"],
    ]);
    const sentences = within(screen.getByRole("list", { name: "How the members relate, in words" }))
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(sentences).toEqual([
      "Done with Log in in web, the user goes on to Issue a session in api.",
      "Done with Log in in web, the user goes on to Refund an order in api. Not verified.",
      "worker depends on @shop/api-client, a package of api.",
      "web calls GET /orders/:id, a route of api. A guess.",
    ]);
  });

  it("lists an arrow's evidence on a click of its label, and marks one with a hand-over no one verified", async () => {
    render(<WorkspaceSystemDiagram diagram={await diagram()} titleId="t" mapUrl="/wiki/workspace/map?w=w1" />);

    const handOver = document.querySelector<HTMLButtonElement>(`[data-arrow-label='${HAND_OVER.id}']`)!;
    expect(handOver.hasAttribute("data-unsure")).toBe(true);
    await userEvent.click(handOver);
    const panel = screen.getByRole("region", { name: "Hand-overs from web to api" });
    expect(within(panel).getByRole("link", { name: "Issue a session" }).getAttribute("href")).toBe("/p/y/wiki/features/issue--2");
    expect(within(panel).getByText("not verified")).toBeTruthy();

    const pkg = document.querySelector<HTMLButtonElement>(`[data-arrow-label='${PACKAGE.id}']`)!;
    expect(pkg.hasAttribute("data-unsure")).toBe(false);
    await userEvent.click(pkg);
    const evidence = screen.getByRole("region", { name: "Package dependencies from worker to api" });
    expect(evidence.querySelector("[data-arrow-evidence='package']")!.textContent).toContain('"@shop/api-client": "workspace:*"');
    expect(document.querySelector(`g[data-flow-arrow='${PACKAGE.id}']`)!.getAttribute("data-emphasis")).toBe("lit");
    expect(document.querySelector(`g[data-flow-arrow='${HAND_OVER.id}']`)!.getAttribute("data-emphasis")).toBe("faded");

    const call = document.querySelector<HTMLButtonElement>(`[data-arrow-label='${CALL.id}']`)!;
    expect(call.hasAttribute("data-unsure")).toBe(true);
    await userEvent.click(call);
    const request = screen.getByRole("region", { name: "API calls from web to api" });
    expect(request.textContent).toContain("src/orders.ts:4");
    expect(request.textContent).toContain("GET /orders/:id at server.js:12");
    expect(within(request).getByText("a guess")).toBeTruthy();
  });
});
