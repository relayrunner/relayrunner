import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { getOverviewSignals } from "./overview";
import { queryClient } from "./query";

vi.mock("@/lib/api", () => ({ api: vi.fn(), onApiError: vi.fn() }));

afterEach(() => {
  queryClient.clear();
  vi.resetAllMocks();
});

function requests() {
  return vi.mocked(api).mock.calls.map(([path]) => path);
}

test("Overview skips the breakdown for both the active and an operator-selected workspace", async () => {
  vi.mocked(api).mockResolvedValue({});
  await getOverviewSignals("30d");
  await getOverviewSignals("30d", "other");
  expect(requests()).toEqual([
    "/signals?days=30&breakdown=0",
    "/admin/workspaces/other/signals?days=30&breakdown=0",
  ]);
});
