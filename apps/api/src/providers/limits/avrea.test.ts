import { expect, test } from "vitest";
import { avrea } from "./avrea.ts";
import { limitsContext } from "./testing.ts";

const job = { repo: "acme/app", label: "avrea-ubuntu-latest" };

test("gives Avrea's own count of the free minutes, with no runway to leave", async () => {
  const account = await avrea.readAccount(
    limitsContext(async (input) =>
      Response.json(
        String(input).endsWith("/service-tokens/self")
          ? { organization_id: "org-1" }
          : { free_tier_cents_total: 1200, free_tier_cents_remaining: 720 },
      ),
    ),
  );
  expect(avrea.limitsFor(account, job)).toEqual({
    freeMinutes: {
      status: "ok",
      accountLogin: "",
      quotaMinutes: 3000,
      usedMinutes: 1200,
      burnRatePerHour: null,
    },
  });
});

test("limits nothing when Avrea names no free tier", () => {
  expect(avrea.limitsFor({ freeMinutes: null }, job)).toEqual({});
});
