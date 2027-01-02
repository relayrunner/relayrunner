import { expect, test } from "vitest";
import { minutesProviders } from "./free-minutes";

test("a repeated step reads its free minutes once and skips providers outside the order", () => {
  expect(
    minutesProviders([{ key: "github" }, { key: "blacksmith" }, { key: "blacksmith" }]),
  ).toEqual(["blacksmith"]);
  expect(minutesProviders([{ key: "machine" }])).toEqual([]);
});
