import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { queryClient } from "./query";
import { prefetchRouter } from "./router-page";

vi.mock("@/lib/api", () => ({ api: vi.fn(), onApiError: vi.fn() }));

afterEach(() => {
  queryClient.clear();
  vi.resetAllMocks();
});

function requests() {
  return vi.mocked(api).mock.calls.map(([path]) => path);
}

test.each([false, true])("Router panels start independently, can read balance = %s", (manager) => {
  // No response has settled when the last request starts.
  vi.mocked(api).mockResolvedValue({ installed: [], connections: [], repositories: [] });
  prefetchRouter("dev", { repo: "org/site" }, manager);
  expect(requests()).toEqual(
    expect.arrayContaining([
      "/workspaces/dev/router-setup",
      "/workspaces/dev/provider-apps",
      "/workspaces/dev/job-estimates?repo=org%2Fsite",
      "/usage/actions",
      "/machines",
      "/providers/spend",
      "/providers/connections",
    ]),
  );
  expect(requests().filter((path) => path.startsWith("/balance"))).toEqual(
    manager ? ["/balance", "/balance/spend"] : [],
  );
});
