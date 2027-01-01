import { describe, expect, test } from "vitest";
import { isPoolStatusFresh, parsePoolStatus } from "./status.ts";

const observedAt = "2026-12-31T16:00:00Z";
const now = Date.parse(observedAt);
const capacity = { slots: 1, assigned: 3, running: 2 };
const ready = { observedAt, status: "ready", capacity };
const json = JSON.stringify(ready);
const invalid = { code: "INVALID_REQUEST", status: 400 };

function request(body: BodyInit | null, type = "application/json") {
  const init = { method: "PUT", headers: { "content-type": type }, body, duplex: "half" as const };
  return new Request("https://api.invalid/", init);
}

describe("pool status", () => {
  test("accepts assignments above a reduced limit and preserves nanoseconds across offsets", async () => {
    const body = JSON.stringify({
      ...ready,
      observedAt: "2026-12-31T11:00:00.123456789-05:00",
      sampledAt: "2026-12-31T17:00:00.123456788+01:00",
    });
    expect(await parsePoolStatus(request(body, "Application/JSON; charset=utf-8"), now)).toEqual({
      ...ready,
      observedAt: "2026-12-31T16:00:00.123456789Z",
      sampledAt: "2026-12-31T16:00:00.123456788Z",
    });
  });

  test.each(["unknown", "unavailable"])("accepts %s without counts", async (status) => {
    const body = JSON.stringify({ observedAt, status });
    expect(await parsePoolStatus(request(body), now)).toEqual({
      observedAt: "2026-12-31T16:00:00.000000000Z",
      status,
    });
  });

  test.each([
    null,
    [],
    {},
    { status: "unknown" },
    { observedAt, status: "ready" },
    { ...ready, status: "unknown" },
    { ...ready, status: "unavailable" },
    { ...ready, status: "Ready" },
    { ...ready, capacity: null },
    { ...ready, sampledAt: null },
    { ...ready, extra: 0 },
    { ...ready, sampledAt: "2026-12-31T16:00:00.000000001Z" },
    { ...ready, sampledAt: "2026-12-31T15:58:30Z" },
    { ...ready, observedAt: "2026-12-31T16:00:05.000000001Z" },
    { ...ready, observedAt: "2026-12-31T16:00Z" },
    { ...ready, observedAt: "2026-12-31T16:00:00" },
    { ...ready, observedAt: "2026-12-31T16:00:00+00:60" },
    { ...ready, observedAt: "2026-12-31T16:00:00+24:00" },
    ...[
      { slots: 0 },
      { slots: 2147483648 },
      { assigned: 2147483648 },
      { assigned: -1, running: 0 },
      { running: 4 },
      { running: -1 },
      { running: 0.5 },
      { assigned: null },
      { slots: "2" },
      { running: undefined },
      { assigned: undefined },
      { slots: undefined },
      { extra: 1 },
    ].map((values) => ({ ...ready, capacity: { ...capacity, ...values } })),
  ])("rejects invalid fields and timestamps %#", async (body) => {
    await expect(parsePoolStatus(request(JSON.stringify(body)), now)).rejects.toMatchObject(
      invalid,
    );
  });

  test.each([
    "2026-02-29T12:00:00Z",
    "0001-01-01T00:00:00Z",
    "0000-01-01T00:00:00+12:00",
    "9999-12-31T23:59:59-12:00",
  ])("rejects invalid or unrepresentable UTC dates %s", (date) => {
    expect(isPoolStatusFresh(date, null, Date.parse(date))).toBe(false);
  });

  test.each([
    "",
    json + "{}",
    json.slice(0, -1),
    "\ufeff" + json,
    json.replace('"status"', '"status":"ready","status"'),
    json.replace('"status"', '"statu\\u0073":"ready","status"'),
    json.replace('"slots"', '"slots":1,"slots"'),
    json.replace('"slots"', '"sl\\u006fts":2,"slots"'),
    json.replace('"slots":1', '"slots":1.0'),
    json.replace('"slots":1', '"slots":1e0'),
  ])("rejects ambiguous or malformed JSON %#", async (body) => {
    await expect(parsePoolStatus(request(body), now)).rejects.toMatchObject(invalid);
  });

  test("rejects invalid UTF-8", async () => {
    const bytes = new TextEncoder().encode(json);
    bytes[4] = 0xff;
    await expect(parsePoolStatus(request(bytes), now)).rejects.toMatchObject(invalid);
  });

  test.each(["", "text/plain", "application/json, text/plain", "application/json;invalid"])(
    "rejects media type %s",
    async (type) => {
      await expect(parsePoolStatus(request(json, type), now)).rejects.toMatchObject({
        code: "UNSUPPORTED_MEDIA_TYPE",
        status: 415,
      });
    },
  );

  test("rejects excessive content length before reading", async () => {
    const input = request(json);
    input.headers.set("content-length", "4097");
    await expect(parsePoolStatus(input, now)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(input.bodyUsed).toBe(false);
  });

  test("checks streamed bytes even with an understated header", async () => {
    const input = request(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(json.padEnd(4096)));
          controller.enqueue(new Uint8Array([32]));
          controller.close();
        },
      }),
    );
    input.headers.set("content-length", "1");
    await expect(parsePoolStatus(input, now)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    await expect(parsePoolStatus(request(json.padEnd(4096)), now)).resolves.toMatchObject({
      capacity,
    });
  });

  test("uses the oldest sample and an inclusive future boundary", () => {
    expect(isPoolStatusFresh(observedAt, null, now)).toBe(true);
    expect(isPoolStatusFresh(observedAt, undefined, now + 90_000)).toBe(false);
    expect(isPoolStatusFresh(observedAt, "2026-12-31T15:58:30Z", now)).toBe(false);
    expect(isPoolStatusFresh(observedAt, "2026-12-31T15:58:30.000000001Z", now)).toBe(true);
    expect(isPoolStatusFresh("2026-12-31T16:00:05Z", null, now)).toBe(true);
    expect(isPoolStatusFresh("2026-12-31T16:00:05.000000001Z", null, now)).toBe(false);
  });
});
