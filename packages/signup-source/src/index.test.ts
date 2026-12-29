import { expect, test } from "vitest";
import { carryingHref, readSource } from "./browser.ts";
import { formatSource, parseSource, SOURCE_PARAM, sourceName } from "./index.ts";

const home = "https://relayrunner.dev/";

test("reads the linking site, the campaign tags and the page", () => {
  expect(readSource("https://relayrunner.dev/integrations?x=1", "https://www.google.com/")).toEqual(
    { referrer: "google.com", page: "relayrunner.dev/integrations" },
  );
  expect(readSource(`${home}?utm_source=chatgpt.com`, "")).toEqual({
    utm_source: "chatgpt.com",
    page: "relayrunner.dev/",
  });
  expect(readSource(`${home}?ref=producthunt`, "")?.utm_source).toBe("producthunt");
  expect(sourceName(readSource(home, "")!)).toBe("direct");
});

test("prefers what the last page passed on, and doesn't count our own pages as a source", () => {
  const first = { referrer: "t.co", page: "relayrunner.dev/" };
  const next = `https://app.relayrunner.dev/login?${SOURCE_PARAM}=${encodeURIComponent(formatSource(first))}`;
  expect(readSource(next, home)).toEqual(first);
  expect(readSource("https://app.relayrunner.dev/login", home)).toBeNull();
  expect(readSource(home, "https://relayrunner.app/")).toBeNull();
});

test("ignores a return from GitHub on the dashboard, not a link from GitHub to the site", () => {
  const github = "https://github.com/";
  expect(readSource("https://app.relayrunner.dev/login", github, ["github.com"])).toBeNull();
  expect(readSource(home, github)?.referrer).toBe("github.com");
});

test("adds the source to our pages and the dashboard only", () => {
  const source = { referrer: "t.co" };
  const carried = (href: string) => {
    const url = carryingHref(href, home, source);
    return url && parseSource(new URL(url).searchParams.get(SOURCE_PARAM));
  };
  expect(carried("/integrations#pricing")).toEqual(source);
  expect(carried("https://app.relayrunner.dev")).toEqual(source);
  for (const href of [
    "#providers",
    "/setup.md",
    "mailto:hi@relayrunner.dev",
    "https://github.com/relayrunner/relayrunner",
    "https://status.relayrunner.dev",
    "https://app.relayrunner.dev/api/status",
  ])
    expect(carried(href), href).toBeNull();
});

test("drops control characters, long values and unknown fields", () => {
  const value = new URLSearchParams({ referrer: "a\nb", page: "p".repeat(300), other: "1" });
  expect(parseSource(value.toString())).toEqual({ referrer: "ab", page: "p".repeat(100) });
  expect(parseSource("other=1")).toBeNull();
  expect(parseSource(undefined)).toBeNull();
});
