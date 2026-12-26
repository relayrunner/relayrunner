import { beforeEach, describe, expect, test, vi } from "vitest";
import { loadMe, ME_TTL_MS, resetRememberedMe, type Me, type WorkspaceApi } from "./api.ts";

const me: Me = { user: { id: "u1" }, agent: { grantId: "g1", workspaces: [] } };
const fakeApi = () => vi.fn(async () => me) as unknown as WorkspaceApi & ReturnType<typeof vi.fn>;
// A token shaped like the API's: a JWT whose payload says when it expires, in seconds.
const tokenExpiringAt = (ms: number) =>
  `e30.${btoa(JSON.stringify({ exp: ms / 1000 })).replaceAll("=", "")}.sig`;

beforeEach(resetRememberedMe);

describe("loadMe", () => {
  test("stops remembering a token when the token itself expires", async () => {
    const api = fakeApi();
    const token = tokenExpiringAt(10_000);
    await loadMe(api, token, 0);
    await loadMe(api, token, 9_999);
    expect(api).toHaveBeenCalledTimes(1);
    await loadMe(api, token, 10_000);
    expect(api).toHaveBeenCalledTimes(2);
  });

  test("remembers a token it can't read for the usual time, and each token apart", async () => {
    const api = fakeApi();
    await loadMe(api, "opaque", 0);
    await loadMe(api, "opaque", ME_TTL_MS - 1);
    expect(api).toHaveBeenCalledTimes(1);
    await loadMe(api, "another", ME_TTL_MS - 1);
    await loadMe(api, "opaque", ME_TTL_MS);
    expect(api).toHaveBeenCalledTimes(3);
  });

  test("doesn't remember a token the API refused", async () => {
    const api = vi.fn(async () => {
      throw new Error("refused");
    }) as unknown as WorkspaceApi & ReturnType<typeof vi.fn>;
    await expect(loadMe(api, "bad", 0)).rejects.toThrow("refused");
    await expect(loadMe(api, "bad", 1)).rejects.toThrow("refused");
    expect(api).toHaveBeenCalledTimes(2);
  });
});
