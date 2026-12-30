import { describe, expect, test } from "vitest";
import worker from "./index.ts";

// The assets layer with not_found_handling "none": the files it has, and a 404 for anything else.
const files: Record<string, string> = { "/": "index", "/favicon.png": "icon" };
const env = {
  ASSETS: {
    fetch: async (request: Request) => {
      const file = files[new URL(request.url).pathname];
      return new Response(file ?? null, { status: file ? 200 : 404 });
    },
  },
} as unknown as Parameters<typeof worker.fetch>[1];

const ask = (path: string, method = "GET") =>
  worker.fetch(new Request(`https://app.relayrunner.dev${path}`, { method }), env);

describe("paths no file has", () => {
  test("a page gets index.html", async () => {
    const response = await ask("/runners/abc?tab=jobs");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("index");
  });

  test("a missing build file gets a 404, never index.html", async () => {
    const response = await ask("/assets/page-gone.js");
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("html");
  });

  test("a write gets a 404", async () => {
    expect((await ask("/runners", "POST")).status).toBe(404);
  });
});
