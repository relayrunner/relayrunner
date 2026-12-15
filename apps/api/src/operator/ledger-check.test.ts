import { describe, expect, test } from "vitest";
import { checkLedger, formatLedgerCheck, type LedgerRows } from "./ledger-check.ts";

const lease = (
  requestId: string,
  state: LedgerRows["leases"][number]["state"],
  refusal: string | null = null,
) => ({
  requestId,
  workspaceId: "ws1",
  provider: "mock",
  state,
  refusal,
  jobId: null,
});
const at = (s: number) => new Date(Date.UTC(2031, 0, 1, 12, 0, s));

function rows(partial: Partial<LedgerRows>): LedgerRows {
  return { leases: [], purchases: [], receipts: [], holds: [], balances: [], ...partial };
}

describe("checkLedger", () => {
  test("a lease that ran, was charged and settled has no problems", () => {
    const check = checkLedger(
      rows({
        leases: [lease("a", "ended"), lease("b", "cancelled"), lease("c", "refused", "full")],
        purchases: [
          { requestId: "a", billedSeconds: 90, amountMicros: 5_000, tookJob: true },
          { requestId: "b", billedSeconds: 60, amountMicros: 3_000, tookJob: false },
        ],
        receipts: [
          {
            requestId: "a",
            billedSeconds: 90,
            amountMicros: 6_000,
            jobStartedAt: at(0),
            jobCompletedAt: at(70),
          },
        ],
        holds: [
          { requestId: "a", amountMicros: 400_000, state: "settled" },
          { requestId: "b", amountMicros: 400_000, state: "released" },
          { requestId: "c", amountMicros: 400_000, state: "released" },
        ],
        balances: [{ workspaceId: "ws1", micros: 994_000 }],
      }),
    );
    expect(check.problems).toEqual([]);
    expect(check.totals).toEqual([
      {
        provider: "mock",
        leases: 3,
        refused: 1,
        tookJob: 1,
        unused: 1,
        receiptMicros: 6_000,
        purchaseMicros: 8_000,
      },
    ]);
    expect(check.refusals).toEqual({ full: 1 });
  });

  test("flags each kind of mismatch", () => {
    const check = checkLedger(
      rows({
        leases: [
          lease("stuck", "online"),
          lease("nopurchase", "ended"),
          lease("noreceipt", "ended"),
          lease("meter", "ended"),
          lease("refused", "refused", "no_answer"),
        ],
        purchases: [
          { requestId: "noreceipt", billedSeconds: 60, amountMicros: 1, tookJob: true },
          { requestId: "meter", billedSeconds: 60, amountMicros: 1, tookJob: true },
        ],
        receipts: [
          {
            requestId: "meter",
            billedSeconds: 30,
            amountMicros: 500,
            jobStartedAt: at(0),
            jobCompletedAt: at(50),
          },
          {
            requestId: "refused",
            billedSeconds: 60,
            amountMicros: 1,
            jobStartedAt: null,
            jobCompletedAt: null,
          },
        ],
        holds: [
          { requestId: "stuck", amountMicros: 100, state: "active" },
          { requestId: "meter", amountMicros: 100, state: "released" },
        ],
        balances: [{ workspaceId: "ws1", micros: -5 }],
      }),
    );
    expect(check.problems.map((p) => [p.kind, p.requestId])).toEqual([
      ["stuck", "stuck"],
      ["hold_active", "stuck"],
      ["no_purchase", "nopurchase"],
      ["job_without_receipt", "noreceipt"],
      ["meter_mismatch", "meter"],
      ["over_hold", "meter"],
      ["hold_not_settled", "meter"],
      ["under_billed", "meter"],
      ["refused_with_receipt", "refused"],
      ["negative_balance", undefined],
    ]);
  });
});

test("formatLedgerCheck lists totals and problems", () => {
  const text = formatLedgerCheck({
    since: "2031-01-01T05:00:00.000Z",
    until: "2031-01-02T05:00:00.000Z",
    totals: [
      {
        provider: "mock",
        leases: 2,
        refused: 0,
        tookJob: 1,
        unused: 1,
        receiptMicros: 6_000,
        purchaseMicros: 8_000,
      },
    ],
    refusals: {},
    problems: [
      {
        kind: "stuck",
        workspaceId: "ws1",
        workspace: "Synthetic <b>",
        requestId: "a",
        detail: "still online",
      },
    ],
  });
  expect(text).toContain("*Ledger check 2031-01-01* · 1 problem(s)");
  expect(text).toContain(
    "mock: 2 leases, 1 took a job, 1 unused, 0 refused · charged $0.0060, cost $0.0080",
  );
  expect(text).toContain("stuck · Synthetic &lt;b&gt; · `a` · still online");
});
