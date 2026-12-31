import { expect, test } from "vitest";
import {
  isLeaseProvider,
  leasedRunnerName,
  leasesHosted,
  ranOnLabels,
  sandboxLabel,
  sandboxOfLabels,
} from "./sandbox.ts";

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

test("a Balance job that moved puts the provider that ran it first", () => {
  const label = sandboxLabel("ubicloud", 2, "0123456789ab");
  const moved = leasedRunnerName(label, "groundbox");
  expect(leasedRunnerName(label, "ubicloud")).toBe(label);
  expect(moved).toBe("relayrunner-groundbox-2cpu-0123456789ab");
  expect(ranOnLabels([label], moved)).toEqual([moved, label]);
  expect(ranOnLabels([label], `${moved}-2`)).toEqual([moved, label]);
  // It ran where its label says, on a runner of someone else's, or on none yet.
  for (const name of [label, `${label}-2`, "relayrunner-takeover-42", null])
    expect(ranOnLabels([label], name)).toEqual([label]);
  expect(ranOnLabels(["ubuntu-latest"], moved)).toEqual(["ubuntu-latest"]);
});
