import { describe, expect, test } from "vitest";
import type { WebhookMessage } from "@relayrunner/github-webhooks";
import { maybeRefused } from "./github-refusals.ts";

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
      runnerName: null,
      labels: ["ubuntu-latest"],
      createdAt: "2026-12-13T17:00:00Z",
      ...job,
    },
  }) as unknown as JobMessage;

describe("maybeRefused", () => {
  test("a failed GitHub-hosted job no runner took", () => {
    expect(maybeRefused(message())).toBe(true);
  });

  test("not a job that ran, passed, is still going, or isn't GitHub-hosted", () => {
    expect(maybeRefused(message({ runnerName: "GitHub Actions 12" }))).toBe(false);
    expect(maybeRefused(message({ conclusion: "success" }))).toBe(false);
    expect(maybeRefused(message({ conclusion: "cancelled" }))).toBe(false);
    expect(maybeRefused(message({}, "queued"))).toBe(false);
    expect(maybeRefused(message({ labels: ["self-hosted", "linux"] }))).toBe(false);
    expect(maybeRefused(message({ labels: ["rr-0123456789ab"] }))).toBe(false);
  });
});
