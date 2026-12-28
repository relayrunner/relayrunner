import { expect, test, vi } from "vitest";
import { api } from "@/lib/api";
import { getProviderApps } from "./provider-apps";

vi.mock("@/lib/api", () => ({ api: vi.fn() }));

test("only overlapping reads for the same workspace share the installed apps request", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ installed: ["depot"] })
    .mockResolvedValueOnce({ installed: null })
    .mockResolvedValueOnce({ installed: [] });

  const table = getProviderApps("a");
  const setup = getProviderApps("a");
  const other = getProviderApps("b");
  expect(await Promise.all([table, setup, other])).toEqual([["depot"], ["depot"], null]);
  expect(api).toHaveBeenCalledTimes(2);

  expect(await getProviderApps("a")).toEqual([]);
  expect(api).toHaveBeenCalledTimes(3);
});
