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

describe("finalUsage", () => {
  test("reads a final report", () => {
    expect(
      finalUsage({
        status: "final",
        rate: "mock-2vcpu-linux",
        billed_seconds: 60,
        start: "2026-12-15T10:00:00Z",
        end: null,
      }),
    ).toEqual({
      rate: "mock-2vcpu-linux",
      billedSeconds: 60,
      usageStartedAt: accepted,
      usageEndedAt: null,
    });
  });

  test("is null for usage still accruing or a report it can't charge from", () => {
    expect(finalUsage(null)).toBeNull();
    expect(finalUsage({ status: "accruing", rate: "r", billed_seconds: 60 })).toBeNull();
    expect(finalUsage({ status: "final", rate: "", billed_seconds: 60 })).toBeNull();
    expect(finalUsage({ status: "final", rate: "r", billed_seconds: -1 })).toBeNull();
    expect(finalUsage({ status: "final", rate: "r", billed_seconds: 1.5 })).toBeNull();
  });
});

describe("chargeMicros", () => {
  test("is billed seconds at the price a minute, rounded up to a whole micro-dollar", () => {
    expect(chargeMicros(60, 3600)).toBe(3600);
    expect(chargeMicros(125, 3600)).toBe(7500);
    expect(chargeMicros(1, 1250)).toBe(21);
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
