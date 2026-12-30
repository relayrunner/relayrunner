import { describe, expect, test } from "vitest";
import { setupParts } from "./setup.ts";

describe("setupParts", () => {
  test("an app counts as installed once jobs ran there, and is unknown when GitHub can't say", () => {
    expect(setupParts("runs-on", { apps: null, ran: false })).toEqual({ app: null });
    expect(setupParts("runs-on", { apps: null, ran: true })).toEqual({ app: true });
    expect(setupParts("runs-on", { apps: [], ran: false })).toEqual({ app: false });
    expect(setupParts("runs-on", { apps: ["runs-on"], ran: false })).toEqual({ app: true });
  });

  test("a billing provider's account is connected, rejected or none", () => {
    const facts = { apps: ["depot"], ran: false };
    expect(setupParts("depot", facts)).toEqual({ app: true, account: "none" });
    expect(
      setupParts("depot", { ...facts, connection: { connected: true, failure: null } }),
    ).toMatchObject({ account: "connected" });
    expect(
      setupParts("depot", { ...facts, connection: { connected: true, failure: "token_rejected" } }),
    ).toMatchObject({ account: "rejected" });
    // A failed sync that isn't a rejected token still counts as connected.
    expect(
      setupParts("depot", { ...facts, connection: { connected: true, failure: "error" } }),
    ).toMatchObject({ account: "connected" });
  });

  test("GitHub's own runners need nothing, and a sandbox provider needs only its account", () => {
    expect(setupParts("github", { apps: [], ran: false })).toEqual({});
    expect(setupParts("modal", { apps: [], ran: false, sandboxConnected: true })).toEqual({
      account: "connected",
    });
  });

  test("a provider paid from the balance needs nothing, whatever the Modal account says", () => {
    expect(setupParts("pcplace", { apps: [], ran: false, sandboxConnected: true })).toEqual({});
  });
});
