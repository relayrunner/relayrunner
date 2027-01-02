// Model-checks the waiting line. Today's re-read must keep OneMachine and
// LineOrRoute. Dropping the re-read must break them.
import { beforeAll, describe, expect, test } from "vitest";
import { checkSpec, formatTrace, readSpec } from "../lib/everystate.ts";

const modules = { WaitingLine: readSpec(import.meta.url, "WaitingLine.tla") };

beforeAll(async () => {
  const { initEverystate } = await import("../lib/everystate.ts");
  await initEverystate();
});

describe("waiting line model", () => {
  test("today's re-read keeps one machine and line-or-route", async () => {
    const result = await checkSpec({
      root: "WaitingLine",
      modules,
      config: readSpec(import.meta.url, "WaitingLine.cfg"),
    });
    expect(result.message ?? result.status, formatTrace(result)).toBe("ok");
  });

  test("dropping the re-read breaks LineOrRoute or OneMachine", async () => {
    const result = await checkSpec({
      root: "WaitingLine",
      modules,
      config: readSpec(import.meta.url, "DropReread.cfg"),
    });
    expect(result.status, formatTrace(result)).toBe("invariant");
    expect(["OneMachine", "LineOrRoute"]).toContain(result.name);
  });
});
