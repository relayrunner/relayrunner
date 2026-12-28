import { describe, expect, it } from "vitest";
import { startAnswer } from "@relayrunner/provider-adapter/provider-api";
import { sandboxFailure } from "./provider-api-sandbox.ts";

describe("sandboxFailure", () => {
  it.each([
    [503, { error: { code: "unavailable", outcome: "failed" } }, "full"],
    [429, null, "full"],
    [422, { error: { code: "unsupported", outcome: "failed" } }, "error"],
    [402, { error: { code: "quota_exceeded", outcome: "failed" } }, "error"],
    [401, null, "auth"],
    [403, { error: { code: "forbidden", outcome: "failed" } }, "auth"],
    [500, null, "error"],
  ])("maps %i", (status, body, reason) => {
    const result = startAnswer(status, body);
    if (result.ok) throw new Error("accepted");
    expect(sandboxFailure(result)).toMatchObject({ ok: false, reason });
  });

  it("reads an unanswered start as an error", () => {
    expect(sandboxFailure({ ok: false, refusal: null, message: "no answer" })).toEqual({
      ok: false,
      reason: "error",
      message: "no answer",
    });
  });
});
