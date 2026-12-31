import { describe, expect, test } from "vitest";
import { scrub, scrubUrl } from "./analytics";

describe("scrubUrl", () => {
  test("drops the values of parameters that can name a repo, workflow or person", () => {
    expect(
      scrubUrl("https://app.relayrunner.dev/usage?repo=acme%2Fsecret&range=7d&person=ada#top"),
    ).toBe("https://app.relayrunner.dev/usage?repo=&range=7d&person=");
  });

  test("keeps the site's own addresses whole", () => {
    const url = "https://relayrunner.dev/docs/guides?ref=hn";
    expect(scrubUrl(url)).toBe(url);
  });

  test("leaves a URL with no parameters, or one it can't read, as it is", () => {
    expect(scrubUrl("https://app.relayrunner.dev/runners")).toBe(
      "https://app.relayrunner.dev/runners",
    );
    expect(scrubUrl("not a url")).toBe("not a url");
  });
});

test("scrub covers the first page's address, which goes on the person", () => {
  const url = "https://app.relayrunner.dev/usage?repo=acme%2Fsecret";
  const clean = "https://app.relayrunner.dev/usage?repo=";
  const event = {
    uuid: "1",
    event: "$identify",
    properties: { $current_url: url, $session_entry_url: url },
    $set_once: { $initial_current_url: url, $initial_referring_domain: "google.com" },
  };
  expect(scrub(event as never)).toMatchObject({
    properties: { $current_url: clean, $session_entry_url: clean },
    $set_once: { $initial_current_url: clean, $initial_referring_domain: "google.com" },
  });
});
