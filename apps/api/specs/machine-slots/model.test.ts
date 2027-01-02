// Model-checks machine slots. Base and HelloFix must pass. Reconnect and Lapse
// still break NoWastedSend on today's hello and hold rules.
import { beforeAll, describe, expect, test } from "vitest";
import { checkSpec, formatTrace, readSpec } from "../lib/everystate.ts";

const modules = { MachineSlots: readSpec(import.meta.url, "MachineSlots.tla") };

beforeAll(async () => {
  const { initEverystate } = await import("../lib/everystate.ts");
  await initEverystate();
});

describe("machine slots model", () => {
  test.each(["Base.cfg", "HelloFix.cfg"])(
    "%s keeps NeverOverrun and NoWastedSend",
    async (config) => {
      const result = await checkSpec({
        root: "MachineSlots",
        modules,
        config: readSpec(import.meta.url, config),
      });
      expect(result.message ?? result.status, formatTrace(result)).toBe("ok");
    },
  );

  test.each(["Reconnect.cfg", "Lapse.cfg"])("%s still breaks NoWastedSend", async (config) => {
    const result = await checkSpec({
      root: "MachineSlots",
      modules,
      config: readSpec(import.meta.url, config),
    });
    expect(result.status, formatTrace(result)).toBe("invariant");
    expect(result.name).toBe("NoWastedSend");
  });
});
