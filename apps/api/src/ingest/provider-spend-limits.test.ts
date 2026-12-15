import { describe, expect, test } from "vitest";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { maybeSpendLimited } from "./provider-spend-limits.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

const message = (job: Partial<JobMessage["job"]> = {}, action = "completed") =>
  ({
    event: "workflow_job",
    action,
    installationId: 7,
    repository: { fullName: "acme/app" },
    job: {
      id: 1,
      conclusion: "failure",
      ranSteps: false,
      labels: ["blacksmith-2vcpu-ubuntu-2404"],
      createdAt: "2026-12-15T17:00:00Z",
      ...job,
    },
  }) as unknown as JobMessage;

describe("maybeSpendLimited", () => {
  test("a failed Blacksmith job whose own steps never started", () => {
    expect(maybeSpendLimited(message())).toBe("blacksmith");
    expect(maybeSpendLimited(message({ ranSteps: null }))).toBe("blacksmith");
  });

  test("not a job that ran its steps, passed, is still going, or isn't on such a provider", () => {
    expect(maybeSpendLimited(message({ ranSteps: true }))).toBeNull();
    expect(maybeSpendLimited(message({ conclusion: "success" }))).toBeNull();
    expect(maybeSpendLimited(message({}, "in_progress"))).toBeNull();
    expect(maybeSpendLimited(message({ labels: ["ubuntu-latest"] }))).toBeNull();
    expect(maybeSpendLimited(message({ labels: ["self-hosted", "linux"] }))).toBeNull();
  });
});
