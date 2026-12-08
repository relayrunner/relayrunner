import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clearRepoFiles } from "./github-api.ts";
import { repoFile } from "./repos-api.ts";

describe("repoFile", () => {
  beforeEach(() => clearRepoFiles());
  afterEach(() => vi.unstubAllGlobals());

  test("re-reads an unchanged file with its ETag, which GitHub does not count against the limit", async () => {
    const headers = { etag: '"abc"' };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("retry: 2", { status: 200, headers }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers }));
    vi.stubGlobal("fetch", fetch);

    expect(await repoFile("ghs_test", "acme/app", ".github/relayrunner.yml")).toBe("retry: 2");
    expect(await repoFile("ghs_test", "acme/app", ".github/relayrunner.yml")).toBe("retry: 2");
    expect(fetch).toHaveBeenCalledTimes(2);
    const init = fetch.mock.calls[1][1] as RequestInit;
    expect((init.headers as Record<string, string>)["if-none-match"]).toBe('"abc"');
  });

  test("remembers an absent file briefly, so the other config path is not asked for every time", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 404 }));
    vi.stubGlobal("fetch", fetch);

    expect(await repoFile("ghs_test", "acme/app", ".github/relayrunner.yml")).toBeNull();
    expect(await repoFile("ghs_test", "acme/app", ".github/relayrunner.yml")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
