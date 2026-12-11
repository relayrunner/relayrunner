import { describe, expect, test } from "vitest";
import { postOtlp, redact } from "./otlp.ts";

const headers = { "x-api-key": "sk-live-1234567890" };

function fetcherReturning(response: Response) {
  const calls: RequestInit[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return response;
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("postOtlp", () => {
  test("doesn't follow redirects, and names only the origin it points at", async () => {
    const { fetcher, calls } = fetcherReturning(
      new Response(null, {
        status: 307,
        headers: { location: "https://elsewhere.example/v1/traces?token=abc" },
      }),
    );
    const sent = await postOtlp("https://otel.example/v1/traces", headers, "{}", fetcher);
    expect(calls[0]?.redirect).toBe("manual");
    expect(sent).toEqual({
      ok: false,
      retry: false,
      error: "307: redirected to https://elsewhere.example; save the URL it redirects to instead",
    });
  });

  test("keeps header values out of an error that echoes the request", async () => {
    const { fetcher } = fetcherReturning(
      new Response("bad key sk-live-1234567890 for this tenant", {
        status: 401,
        statusText: "Unauthorized",
      }),
    );
    const sent = await postOtlp("https://otel.example/v1/traces", headers, "{}", fetcher);
    expect(sent.ok).toBe(false);
    expect(!sent.ok && sent.error).toBe("401 Unauthorized: bad key [redacted] for this tenant");
  });
});

describe("redact", () => {
  test("replaces the longest secret first and leaves very short values alone", () => {
    expect(redact("abc abcdef abcdefgh", ["abcdef", "abcdefgh", "ab"])).toBe(
      "abc [redacted] [redacted]",
    );
  });
});
