import { describe, expect, test } from "vitest";
import { scrubUrl } from "./analytics";

describe("scrubUrl", () => {
  test("drops the values of parameters that can name a repo, workflow or person", () => {
    expect(
      scrubUrl("https://app.relayrunner.dev/usage?repo=acme%2Fsecret&range=7d&person=ada#top"),
    ).toBe("https://app.relayrunner.dev/usage?repo=&range=7d&person=");
  });

  test("leaves a URL with no parameters, or one it can't read, as it is", () => {
    expect(scrubUrl("https://app.relayrunner.dev/runners")).toBe(
      "https://app.relayrunner.dev/runners",
    );
    expect(scrubUrl("not a url")).toBe("not a url");
  });
});
