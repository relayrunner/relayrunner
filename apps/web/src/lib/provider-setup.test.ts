import { afterEach, expect, test, vi } from "vitest";
import { prefetchProviderList } from "@/features/provider/setup";
import { api } from "./api";
import { queryClient } from "./query";

vi.mock("@/lib/api", () => ({ api: vi.fn(), onApiError: vi.fn() }));

afterEach(() => {
  queryClient.clear();
  vi.resetAllMocks();
});

function requests() {
  return vi.mocked(api).mock.calls.map(([path]) => path);
}

test("the methods table only needs the installed apps and any enabled sandbox", () => {
  vi.mocked(api).mockResolvedValue({ installed: [] });
  prefetchProviderList("dev", true, true);
  expect(requests()).toEqual(["/workspaces/dev/provider-apps", "/modal"]);
});

test("setup chips need the connections and order, even with the sandbox off", () => {
  vi.mocked(api).mockResolvedValue({ installed: [], connections: [], order: { steps: [] } });
  prefetchProviderList("dev", false, false);
  expect(requests()).toEqual([
    "/workspaces/dev/provider-apps",
    "/providers/connections",
    "/workspaces/dev/runner-order",
  ]);
});

test("managers can read the balance when provider methods are on", () => {
  vi.mocked(api).mockResolvedValue({ installed: [] });
  prefetchProviderList("dev", true, false, true);
  expect(requests()).toEqual(["/workspaces/dev/provider-apps", "/balance"]);
});
