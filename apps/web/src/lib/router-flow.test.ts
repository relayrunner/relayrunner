import { describe, expect, test } from "vitest";
import { type FlowLink, flowLayout, OTHER_REPOS, providerOrder, spreadLabels } from "./router-flow";

const link = (
  repository: string,
  route: FlowLink["route"],
  provider: string,
  jobs: number,
  cost = 0,
): FlowLink => ({ repository, route, provider, jobs, minutes: jobs * 2, cost });

const layout = (links: FlowLink[], measure: "jobs" | "minutes" | "cost" = "jobs") =>
  flowLayout({
    links,
    measure,
    columns: ["repository", "route", "provider"],
    xs: [0, 100, 200],
    height: 300,
    nodeWidth: 8,
    gap: 10,
  });

describe("router flow layout", () => {
  test("orders providers by jobs, unrecognized labels last", () => {
    expect(
      providerOrder([
        link("a", "first", "other", 500),
        link("a", "first", "github", 10),
        link("b", "first", "machine", 40),
        link("b", "direct", "github", 40),
      ]),
    ).toEqual(["github", "machine", "other"]);
  });

  test("keeps every job in each column and gives each ribbon a path per gap", () => {
    const { total, nodes, ribbons } = layout([
      link("acme/app", "first", "machine", 60),
      link("acme/app", "machines", "blacksmith", 20),
      link("acme/docs", "direct", "github", 20),
    ]);
    expect(total).toBe(100);
    for (const column of ["repository", "route", "provider"] as const)
      expect(nodes.filter((n) => n.column === column).reduce((sum, n) => sum + n.value, 0)).toBe(
        100,
      );
    expect(ribbons.map((r) => r.paths.length)).toEqual([2, 2, 2]);
    // Nodes fit the height.
    for (const node of nodes) expect(node.y + node.height).toBeLessThanOrEqual(300.001);
  });

  test("folds the quietest repos into one node", () => {
    const links = ["a", "b", "c", "d", "e", "f", "g"].map((repo, i) =>
      link(repo, "first", "machine", 100 - i),
    );
    const repos = layout(links).nodes.filter((n) => n.column === "repository");
    expect(repos.map((n) => n.key)).toEqual(["a", "b", "c", "d", "e", OTHER_REPOS]);
    expect(repos.at(-1)!.value).toBe(95 + 94);
  });

  test("leaves out what costs nothing when sized by spend", () => {
    const { total, nodes } = layout(
      [link("a", "first", "machine", 50, 0), link("a", "limit", "github", 5, 0.8)],
      "cost",
    );
    expect(total).toBe(0.8);
    expect(nodes.map((n) => n.key)).toEqual(["a", "limit", "github"]);
  });
});

describe("spreadLabels", () => {
  test("moves crowded labels apart within the plot", () => {
    expect(spreadLabels([10, 50, 280, 290, 295], 30, 0, 300)).toEqual([15, 50, 225, 255, 285]);
  });
});
