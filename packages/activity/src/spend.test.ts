import { expect, test } from "vitest";
import { parseUnhealthyCause, unhealthyCauseText } from "./spend.ts";

test("reads a machine's cause back from its words", () => {
  for (const health of [
    { cause: "disk_full" as const, failures: 1 },
    { cause: "setup_failed" as const, failures: 12 },
  ])
    expect(parseUnhealthyCause(unhealthyCauseText(health))).toEqual(health);
});
