import { expect, test } from "vitest";
import { cellKey, RUNNER_TABLE_ROWS } from "./runner-table.ts";

const row = (id: string) => RUNNER_TABLE_ROWS.find((each) => each.id === id)!;

test("every priced provider has a runner to show", () => {
  for (const { id, cells } of RUNNER_TABLE_ROWS) expect(Object.keys(cells), id).not.toHaveLength(0);
});

test("shows the main line, or the first one when a provider names them all", () => {
  expect(row("groundbox").cells[cellKey("linux", 2)]?.label).toBe("groundbox-2vcpu-ubuntu-2404");
  expect(row("quietrobot").cells[cellKey("linux", 2)]?.label).toBe("quietrobot-2cpu");
});
