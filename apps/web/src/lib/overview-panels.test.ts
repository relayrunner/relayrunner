import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { api } from "./api";
import { unroutableQuery } from "./overview-panels";

vi.mock("./api", () => ({ api: vi.fn() }));

test("the warning refreshes when an operator returns to their workspace, but not on a range change", async () => {
  const client = new QueryClient();
  vi.mocked(api).mockResolvedValue({ failed: 0, reasons: [], cause: null, from: 0, to: 1 });
  const own = unroutableQuery("own");
  // The route's read can finish before the warning mounts.
  await client.prefetchQuery(own);
  const observer = new QueryObserver(client, own);
  const unsubscribe = observer.subscribe(() => {});
  try {
    observer.setOptions(unroutableQuery("own", true));
    observer.setOptions(unroutableQuery("own", false));
    expect(api).toHaveBeenCalledTimes(1);

    observer.setOptions(unroutableQuery("own", true));
    expect(api).toHaveBeenCalledTimes(2);
    expect(api).toHaveBeenLastCalledWith(expect.stringMatching(/^\/workspaces\/own\/unroutable\?/));
  } finally {
    unsubscribe();
    client.clear();
    vi.resetAllMocks();
  }
});
