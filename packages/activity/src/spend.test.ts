import { expect, test } from "vitest";
import {
  backedUpText,
  heldText,
  parseUnhealthyCause,
  providerFullText,
  runningLimitText,
  unhealthyCauseText,
} from "./spend.ts";

test("reads a machine's cause back from its words", () => {
  for (const health of [
    { cause: "disk_full" as const, failures: 1 },
    { cause: "setup_failed" as const, failures: 12 },
  ])
    expect(parseUnhealthyCause(unhealthyCauseText(health))).toEqual(health);
});

test("tells a provider's own limit from the one a step sets", () => {
  const running = { used: 28, needs: 4, limit: 30, unit: "vcpus" as const };
  expect(runningLimitText("Beam", running)).toBe(
    "your jobs on Beam were using 28 of the 30 vCPU this step allows and this one needs 4",
  );
  expect(runningLimitText("Beam", { ...running, plan: true })).toBe(
    "Beam's limit on your account is 30 vCPU at once and 28 were in use",
  );
  expect(
    runningLimitText("Quiet Robot", { used: 1, needs: 1, limit: 1, unit: "jobs", plan: true }),
  ).toBe("Quiet Robot's limit on your account is 1 job at once and 1 was in use");
  expect(runningLimitText("Beam", { ...running, needs: 32, plan: true })).toBe(
    "Beam's limit on your account is 30 vCPU at once and this job needs 32",
  );
});

test("says why a provider would hold a job", () => {
  expect(heldText("Beam", { reason: "no_credit" })).toBe("Beam is out of credit");
  expect(heldText("Beam", { reason: "paused" })).toBe("Beam is paused in its dashboard");
});

test("says what a provider had no room in", () => {
  const room = { cause: "credit" as const, needsUsd: 0.375, freeUsd: 0.374, totalUsd: 1 };
  expect(providerFullText("bead", room)).toBe(
    "bead sets aside $0.38 of credit to start this job and your account had $0.37 free",
  );
  expect(providerFullText("bead", { cause: "size" })).toBe("bead had no machine of this size free");
  expect(backedUpText("bead", { jobs: 1, minutes: 1 })).toBe(
    "1 job on bead had waited over 1 minute for a runner",
  );
});
