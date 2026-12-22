import { describe, expect, test } from "vitest";
import { endpointProblem, instanceHosts } from "./settings.ts";

describe("endpointProblem", () => {
  test("refuses RelayRunner's own domains", () => {
    expect(endpointProblem("https://app.relayrunner.dev/v1")).toMatch(/RelayRunner itself/);
  });

  test("refuses this deploy's own hosts", () => {
    const own = instanceHosts({
      BETTER_AUTH_URL: "https://ci.example.com",
      DASHBOARD_URL: undefined,
    });
    expect(own).toEqual(["ci.example.com"]);
    expect(endpointProblem("https://ci.example.com/api", undefined, own)).toMatch(
      /RelayRunner itself/,
    );
    expect(endpointProblem("https://otel.example.com", undefined, own)).toBeNull();
  });

  test("skips a URL that doesn't parse", () => {
    expect(instanceHosts({ BETTER_AUTH_URL: "not a url", DASHBOARD_URL: "" })).toEqual([]);
  });
});
