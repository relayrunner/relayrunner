import { expect, test, vi } from "vitest";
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

test("without a clear answer, the browser keeps to what it had", async () => {
  const answering = (answer: () => Response) =>
    readCookiesAllowed((async () => answer()) as unknown as typeof fetch);
  const unclear = [
    () => new Response("<html>"),
    () => Response.json({ cookies: true }, { status: 500 }),
    () => {
      throw new Error("offline");
    },
  ];
  try {
    for (const cookie of ["", "ph_phc_x_posthog=1"]) {
      vi.stubGlobal("document", { cookie });
      expect(await answering(() => Response.json({ cookies: true }))).toBe(true);
      expect(await answering(() => Response.json({ cookies: false }))).toBe(false);
      for (const answer of unclear) expect(await answering(answer)).toBe(cookie !== "");
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test("saves the opt-out for a year on the root domain, and deletes it", async () => {
  const save = async (url: string, method = "POST") => {
    const response = await proxyPostHog(new Request(url, { method }));
    return [response.status, response.headers.get("set-cookie")];
  };
  expect(await save("https://relayrunner.dev/ingest/choice?off=1")).toEqual([
    204,
    "rr_analytics_off=1; Max-Age=31536000; Path=/; SameSite=Lax; Domain=relayrunner.dev; Secure",
  ]);
  expect(await save("https://app.relayrunner.dev/ingest/choice?off=0")).toEqual([
    204,
    "rr_analytics_off=1; Max-Age=0; Path=/; SameSite=Lax; Domain=relayrunner.dev; Secure",
  ]);
  expect(await save("https://relayrunner.dev/ingest/choice?off=1", "GET")).toEqual([405, null]);
});
