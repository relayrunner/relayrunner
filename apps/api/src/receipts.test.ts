import { describe, expect, test } from "vitest";
import { sellPrice } from "@relayrunner/providers";
import { eq } from "drizzle-orm";
import { balanceMicros } from "./balance.ts";
import { createDb, schema } from "./db/index.ts";
import { chargeMicros, finalUsage, receiptRow, writeReceipt } from "./receipts.ts";
import { createTestEnv } from "./testing.ts";

const accepted = Date.parse("2026-12-15T10:00:00Z");
const usage = {
  rate: "mock-2vcpu-linux",
  quantity: "125",
  billedSeconds: 125,
  usageStartedAt: accepted + 5_000,
  usageEndedAt: accepted + 130_000,
};
const row = (requestId: string, workspaceId = "w-receipts") =>
  receiptRow({
    requestId,
    workspaceId,
    githubAccountId: 77,
    provider: "mock",
    acceptedAt: accepted,
    createdAt: accepted + 200_000,
    usage,
    job: { jobId: 42, startedAt: accepted + 6_000, completedAt: accepted + 129_000 },
  })!;

const line = (over: Record<string, unknown> = {}) => ({
  item: "machine",
  rate: "mock-2vcpu-linux",
  quantity: "60",
  unit: "machine_second",
  start: "2026-12-15T10:00:00Z",
  end: null,
  ...over,
});

describe("finalUsage", () => {
  test("sums the owed lines of a final report at the accepted rate", () => {
    expect(
      finalUsage(
        {
          status: "final",
          lines: [line(), line({ quantity: "0.5", start: null, end: "2026-12-15T10:01:00Z" })],
        },
        "mock-2vcpu-linux",
      ),
    ).toEqual({
      rate: "mock-2vcpu-linux",
      quantity: "60.5",
      billedSeconds: 61,
      usageStartedAt: accepted,
      usageEndedAt: accepted + 60_000,
      ignored: 0,
    });
  });

  test("leaves out lines at another rate, item or unit, and reads hours as seconds", () => {
    const facts = finalUsage(
      {
        status: "final",
        lines: [
          line({ rate: "mock-4vcpu-linux" }),
          line({ item: "egress", unit: "gb" }),
          line({ unit: "machine_hour", quantity: "0.01" }),
        ],
      },
      "mock-2vcpu-linux",
    );
    expect(facts).toMatchObject({ quantity: "36", billedSeconds: 36, ignored: 2 });
  });

  test("a final report with no lines owes nothing", () => {
    expect(finalUsage({ status: "final", lines: [] }, "r")).toMatchObject({
      quantity: "0",
      billedSeconds: 0,
    });
  });

  test("is null for usage still accruing or a report it can't charge from", () => {
    expect(finalUsage(null, "r")).toBeNull();
    expect(finalUsage({ status: "accruing", lines: [line()] }, "mock-2vcpu-linux")).toBeNull();
    expect(finalUsage({ status: "final", lines: [line()] }, undefined)).toBeNull();
    expect(
      finalUsage({ status: "final", lines: [line({ quantity: "-1" })] }, "mock-2vcpu-linux"),
    ).toBeNull();
    expect(
      finalUsage({ status: "final", lines: [line({ quantity: 60 })] }, "mock-2vcpu-linux"),
    ).toBeNull();
  });
});

describe("chargeMicros", () => {
  test("is the quantity at the price a minute, exact, rounded half-up to a micro-dollar", () => {
    expect(chargeMicros(60, 3600)).toBe(3600);
    expect(chargeMicros(125, 3600)).toBe(7500);
    expect(chargeMicros(1, 1250)).toBe(21);
    expect(chargeMicros(1, 1230)).toBe(21);
    expect(chargeMicros(1, 1200)).toBe(20);
    expect(chargeMicros("0.5", 3600)).toBe(30);
    expect(chargeMicros(0, 3600)).toBe(0);
  });
});

describe("receiptRow", () => {
  test("prices the provider's billed seconds at sellPrice on the day the runner was accepted", () => {
    const price = sellPrice("mock", "mock-2vcpu-linux", "2026-12-15")!.microsPerMinute;
    expect(row("req_a")).toMatchObject({
      rate: "mock-2vcpu-linux",
      billedSeconds: 125,
      microsPerMinute: price,
      amountMicros: chargeMicros(125, price),
      jobId: 42,
      acceptedAt: new Date(accepted),
    });
  });

  test("is null for a rate without a sell price", () => {
    const priced = receiptRow({
      requestId: "req_b",
      workspaceId: "w",
      githubAccountId: 1,
      provider: "mock",
      acceptedAt: accepted,
      createdAt: accepted,
      usage: { ...usage, rate: "mock-64vcpu-linux" },
      job: null,
    });
    expect(priced).toBeNull();
  });
});

describe("writeReceipt and the balance", () => {
  test("a repeated write charges once, and the balance is credits minus receipts", async () => {
    const env = await createTestEnv();
    const db = createDb(env.DB);
    await db.insert(schema.balanceCredit).values({
      id: "credit-1",
      workspaceId: "w-receipts",
      githubAccountId: 77,
      amountMicros: 5_000_000,
      source: "stripe",
      idempotencyKey: "pi_receipts",
      createdAt: new Date(accepted),
    });
    const charge = row("req_c");
    await writeReceipt(db, charge);
    await writeReceipt(db, charge);
    await writeReceipt(db, row("req_other", "w-elsewhere"));

    const kept = await db
      .select()
      .from(schema.receipt)
      .where(eq(schema.receipt.workspaceId, "w-receipts"));
    expect(kept).toHaveLength(1);
    expect(await balanceMicros(db, "w-receipts")).toBe(5_000_000 - charge.amountMicros);
  });

  test("a charge can take the balance below zero", async () => {
    const db = createDb((await createTestEnv()).DB);
    await writeReceipt(db, row("req_d", "w-unfunded"));
    expect(await balanceMicros(db, "w-unfunded")).toBeLessThan(0);
  });
});
