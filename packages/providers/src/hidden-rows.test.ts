import { expect, test } from "vitest";
import { BASE_CATALOG } from "./catalog.ts";
import { hiddenRows, RUNNER_TABLE_ROWS, UNPRICED_TABLE_ROWS } from "./runner-table.ts";

test("an operator's list has a row for every Hidden provider", () => {
  const listed = new Set<string>([
    ...RUNNER_TABLE_ROWS.filter((row) => Object.keys(row.cells).length > 0).map((row) => row.id),
    ...UNPRICED_TABLE_ROWS.map((row) => row.id),
    ...hiddenRows(BASE_CATALOG).map((row) => row.id),
  ]);
  const missing = BASE_CATALOG.filter((p) => p.status === "hidden" && !listed.has(p.id));
  // Modal's row comes from the dashboard, behind its flag.
  expect(missing.map((p) => p.id)).toEqual(["modal"]);
});

test("adds only Hidden providers the table doesn't already show", () => {
  const rows = hiddenRows([
    { id: "pcplace", status: "hidden" },
    { id: "beam", status: "hidden" },
    { id: "added-by-an-operator", status: "hidden" },
    { id: "live-without-prices", status: "live" },
  ]);
  expect(rows.map((row) => row.id)).toEqual(["pcplace", "added-by-an-operator"]);
});
