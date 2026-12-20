import { expect, test } from "vitest";
import { isLeaseProvider, leasesHosted, sandboxLabel, sandboxOfLabels } from "./sandbox.ts";

test("a hosted provider with an adapter is leased through the balance", () => {
  expect(leasesHosted("groundbox")).toBe(true);
  expect(leasesHosted("boat")).toBe(true);
  expect(leasesHosted("blacksmith")).toBe(false);
  expect(leasesHosted("mock")).toBe(false);
  expect(isLeaseProvider("mock")).toBe(true);
  expect(isLeaseProvider("groundbox")).toBe(true);
  expect(isLeaseProvider("modal")).toBe(false);
});

test("reads a per-job label back, for a sandbox or a leased hosted provider", () => {
  const leased = sandboxLabel("groundbox", 4, "0123456789ab");
  expect(sandboxOfLabels([leased])).toEqual({ provider: "groundbox", label: leased, cpus: 4 });
  expect(sandboxOfLabels(["relayrunner-modal-2cpu-0123456789ab"])?.provider).toBe("modal");
  // A provider's own labels aren't per-job labels.
  expect(sandboxOfLabels(["groundbox-4vcpu"])).toBeNull();
});
