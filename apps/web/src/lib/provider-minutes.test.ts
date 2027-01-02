import { afterEach, expect, test, vi } from "vitest";
import { api } from "./api";
import { getProviderMinutes, getProvidersOverview } from "./providers";
import { queryClient } from "./query";

vi.mock("@/lib/api", () => ({ api: vi.fn(), onApiError: vi.fn() }));

afterEach(() => {
  queryClient.clear();
  vi.resetAllMocks();
});

function requests() {
  return vi.mocked(api).mock.calls.map(([path]) => path);
}

test("provider charts request only minutes and Runners still asks for the full report", async () => {
  vi.mocked(api).mockResolvedValue({});
  await getProviderMinutes("30d", "week");
  await getProvidersOverview("30d");
  const [chart, runners] = requests().map((path) => new URL(path, "https://example.org"));
  expect(chart!.searchParams.get("view")).toBe("minutes");
  expect(chart!.searchParams.get("per")).toBe("week");
  expect(runners!.searchParams.has("view")).toBe(false);
});
