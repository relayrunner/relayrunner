import { expect, test } from "vitest";
import { readCookiesAllowed } from "./browser.ts";
import { proxyPostHog } from "./index.ts";
import { cookiesAllowed } from "./region.ts";

test("allows cookies only where consent isn't needed first", () => {
  for (const country of ["US", "IN", "BR"]) expect(cookiesAllowed(country), country).toBe(true);
  for (const country of ["DE", "FR", "GB", "CH", "NO", "CA", "RE"])
    expect(cookiesAllowed(country), country).toBe(false);
});

test("stays cookieless when the country is unknown", () => {
  for (const country of [undefined, null, "", "XX", "T1"])
    expect(cookiesAllowed(country), String(country)).toBe(false);
});

test("answers the region itself, without calling PostHog", async () => {
  const fetcher = (() => {
    throw new Error("called PostHog");
  }) as unknown as typeof fetch;
  const from = async (country?: string) => {
    const request = new Request("https://relayrunner.dev/ingest/region");
    if (country) Object.defineProperty(request, "cf", { value: { country } });
    const response = await proxyPostHog(request, fetcher);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  };
  expect(await from("US")).toEqual({ cookies: true });
  expect(await from("DE")).toEqual({ cookies: false });
  expect(await from()).toEqual({ cookies: false });
});

test("the browser takes anything but a clear yes as a no", async () => {
  const answering = (answer: () => Response) => (async () => answer()) as unknown as typeof fetch;
  expect(await readCookiesAllowed(answering(() => Response.json({ cookies: true })))).toBe(true);
  expect(await readCookiesAllowed(answering(() => Response.json({ cookies: "yes" })))).toBe(false);
  expect(await readCookiesAllowed(answering(() => new Response("<html>")))).toBe(false);
  expect(
    await readCookiesAllowed(answering(() => Response.json({ cookies: true }, { status: 500 }))),
  ).toBe(false);
  expect(
    await readCookiesAllowed(
      answering(() => {
        throw new Error("offline");
      }),
    ),
  ).toBe(false);
});
