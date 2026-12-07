import { describe, expect, test } from "vitest";
import { type Secret, stripeClient, stripeMode } from "./stripe.ts";

// A Secrets Store binding whose secret was never created.
const missing: Secret = {
  get: async () => {
    throw new Error("Secret not found");
  },
};

describe("stripeMode", () => {
  test("reads the mode from the key's prefix", () => {
    expect(stripeMode("sk_test_abc")).toBe("test");
    expect(stripeMode("rk_test_abc")).toBe("test");
    expect(stripeMode("rk_live_abc")).toBe("live");
    expect(stripeMode("pk_test_abc")).toBeNull();
    expect(stripeMode(undefined)).toBeNull();
  });

  test("no client without a key", async () => {
    await expect(stripeClient({})).rejects.toMatchObject({ code: "STRIPE_NOT_CONFIGURED" });
    await expect(stripeClient({ STRIPE_SECRET_KEY: missing })).rejects.toMatchObject({
      code: "STRIPE_NOT_CONFIGURED",
    });
  });
});
