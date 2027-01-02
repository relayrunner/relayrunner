import { QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { freeMinutesQuery } from "./free-minutes";
import { setResetDay } from "./provider-spend";
import { queryClient } from "./query";

vi.mock("./api", () => ({ api: vi.fn() }));

afterEach(() => {
  queryClient.clear();
  vi.resetAllMocks();
});

test("changing a reset day refreshes only that provider's minutes even after a fresh read", async () => {
  const query = freeMinutesQuery("checklane");
  const other = freeMinutesQuery("jog");
  vi.mocked(api).mockResolvedValueOnce({ usedMinutes: 10 });
  await queryClient.prefetchQuery(query);
  queryClient.setQueryData(other.queryKey, null);
  const observer = new QueryObserver(queryClient, query);
  const unsubscribe = observer.subscribe(() => {});
  try {
    vi.mocked(api).mockResolvedValueOnce({ day: 12 }).mockResolvedValueOnce({ usedMinutes: 2 });
    await setResetDay("dev", "checklane", 12);
    expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
      "/providers/checklane/minutes",
      "/workspaces/dev/reset-days/checklane",
      "/providers/checklane/minutes",
    ]);
    expect(await queryClient.fetchQuery(query)).toMatchObject({ usedMinutes: 2 });
    expect(queryClient.getQueryData(other.queryKey)).toBeNull();
  } finally {
    unsubscribe();
  }
});
