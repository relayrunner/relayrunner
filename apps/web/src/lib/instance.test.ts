import { describe, expect, test } from "vitest";
import { instanceLink } from "./instance";

describe("instanceLink", () => {
  test("keeps RelayRunner's own link when unset", () => {
    expect(instanceLink(undefined, "https://relayrunner.dev/terms")).toBe(
      "https://relayrunner.dev/terms",
    );
  });

  test("uses the configured link", () => {
    expect(instanceLink(" https://ci.example.com/terms ", "https://relayrunner.dev/terms")).toBe(
      "https://ci.example.com/terms",
    );
  });

  test("leaves the link out when set to empty", () => {
    expect(instanceLink("", "https://relayrunner.dev/terms")).toBeNull();
    expect(instanceLink("  ", "https://relayrunner.dev/terms")).toBeNull();
  });
});
