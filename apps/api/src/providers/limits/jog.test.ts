import { expect, test } from "vitest";
import type { JogBalance } from "../connections/billing/jog.ts";
import { ProviderBusyError } from "../connections/billing/types.ts";
import { jog } from "./jog.ts";
import { limitsContext } from "./testing.ts";

const limits = (changes: Partial<JogBalance> = {}) =>
  jog.limitsFor(
    {
      organization: "acme",
      balance: {
        availableUsd: 12.5,
        creditLineUsd: 0,
        freeMinutes: { month: 5000, used: 4200, left: 800, pocketLeft: 0 },
        ...changes,
      },
    },
    { repo: "acme/app", label: "jog-2vcpu" },
  );
const outOfCredit = { reason: "out_of_credit" };

test("holds every job once there's no credit left to spend", () => {
  expect(limits().held).toBeUndefined();
  expect(limits({ availableUsd: 0 }).held).toEqual(outOfCredit);
  expect(limits({ availableUsd: -0.4 }).held).toEqual(outOfCredit);
  expect(limits({ availableUsd: null }).held).toBeUndefined();
});

test("counts a credit line as room to spend", () => {
  expect(limits({ availableUsd: -3, creditLineUsd: 10 }).held).toBeUndefined();
  expect(limits({ availableUsd: -10, creditLineUsd: 10 }).held).toEqual(outOfCredit);
});

test("gives Jog's own count of the free minutes, with no runway to leave", () => {
  expect(limits().freeMinutes).toEqual({
    status: "ok",
    accountLogin: "acme",
    quotaMinutes: 5000,
    usedMinutes: 4200,
    burnRatePerHour: null,
  });
  expect(limits({ freeMinutes: null })).toEqual({});
});

test("reads the balance of the connection's organization", async () => {
  const urls: string[] = [];
  const read = (response: Response) =>
    jog.readAccount(
      limitsContext(
        async (input) => {
          urls.push(String(input));
          return response;
        },
        { organization: "acme" },
      ),
    );
  expect(await read(Response.json({ available: 2_500_000 }))).toMatchObject({
    organization: "acme",
    balance: { availableUsd: 2.5, freeMinutes: null },
  });
  expect(urls).toEqual(["https://usejog.com/api/orgs/acme/billing/balance"]);
  const busy = new Response("{}", { status: 429, headers: { "retry-after": "30" } });
  await expect(read(busy)).rejects.toThrow(ProviderBusyError);
});
