import { expect, test, vi } from "vitest";
import { compare } from "../scripts/planetscale-reads.mjs";

const env = { PLANETSCALE_SERVICE_TOKEN_ID: "id", PLANETSCALE_SERVICE_TOKEN: "fake" };
const before = "2026-01-01T00:00:00Z";
const after = "2026-01-08T00:00:00Z";
const args = [
  "--org",
  "org",
  "--database",
  "ci",
  "--before",
  before,
  "--after",
  after,
  "--hours",
  "1",
];
const respond = (start, values) =>
  Response.json({
    interval: 1800,
    series: Object.entries(values).map(([role, points]) => ({
      metric: "blocks_read",
      labels: { role },
      points: points.map((value, i) => [Date.parse(start) / 1000 + i * 1800, value]),
    })),
  });

test("matches dimensions across complete UTC windows and excludes the upper edge", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(respond(before, { app: [12, 8, 99], history: [0, 0] }))
    .mockResolvedValueOnce(respond(after, { history: [1, 2], app: [4, 6, 100] }));
  const { rows } = await compare(args, env, request);
  expect(request).toHaveBeenCalledTimes(2);
  const [target, options] = request.mock.calls[0];
  expect(target.pathname).toBe("/v1/organizations/org/databases/ci/branches/main/metrics");
  expect(target.searchParams.get("to")).toBe("2026-01-01T01:00:00.000Z");
  expect(options.headers.Authorization).toBe("id:fake");
  expect(rows[0]).toMatchObject({
    metric: "blocks_read role=app",
    before: 10,
    after: 5,
    change: "-50.0%",
  });
  expect(rows[1]).toMatchObject({ metric: "blocks_read role=history", change: "—" });
});

test("never presents missing observations as savings", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(respond(before, { app: [5, 7], history: [2, 4] }))
    .mockResolvedValueOnce(respond(after, { app: [1, null] }));
  const { rows } = await compare(args, env, request);
  expect(rows[0]).toMatchObject({ change: "—", samples: "2/1" });
  expect(rows[1]).toMatchObject({ change: "—", after: null });
});

test("rejects overlapping windows, missing credentials and failed requests", async () => {
  const request = vi.fn().mockResolvedValue(new Response("private details", { status: 403 }));
  await expect(
    compare(
      args.map((arg) => (arg === after ? before : arg)),
      env,
      request,
    ),
  ).rejects.toThrow("complete windows");
  await expect(compare(args, {}, request)).rejects.toThrow("read_branch");
  expect(request).not.toHaveBeenCalled();
  await expect(compare(args, env, request)).rejects.toThrow(
    "PlanetScale returned HTTP 403 for 2026-01-01T00:00:00.000Z.",
  );
});

test("rejects different sampling intervals and windows without metrics", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(respond(before, { app: [1, 2] }))
    .mockResolvedValueOnce(
      Response.json({
        interval: 3600,
        series: [{ metric: "blocks_read", points: [[Date.parse(after) / 1000, 10]] }],
      }),
    );
  await expect(compare(args, env, request)).rejects.toThrow("intervals differ");
  await expect(compare(args, env, async () => respond(before, {}))).rejects.toThrow("No samples");
});
