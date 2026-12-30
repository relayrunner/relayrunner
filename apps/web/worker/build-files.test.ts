import { describe, expect, test } from "vitest";
import { buildFile } from "./build-files.ts";

// The assets layer: the live build's files, and index.html for anything else.
const assets = {
  fetch: async (input: RequestInfo | URL) => {
    const { pathname } = new URL((input as Request).url);
    return pathname === "/assets/page-new.js"
      ? new Response("new", { headers: { "content-type": "text/javascript" } })
      : new Response("<!doctype html>", {
          headers: {
            "content-type": "text/html",
            "cache-control": "public, max-age=31536000, immutable",
          },
        });
  },
};

const asked: string[] = [];
const files = {
  get: async (key: string) => {
    asked.push(key);
    if (key !== "assets/page-old.js") return null;
    return {
      body: "old",
      httpEtag: '"old"',
      writeHttpMetadata: (headers: Headers) => headers.set("content-type", "text/javascript"),
    };
  },
} as unknown as Pick<R2Bucket, "get">;

const ask = (path: string, bucket: typeof files | undefined = files, method = "GET") =>
  buildFile(new Request(`https://app.relayrunner.dev${path}`, { method }), assets, bucket);

describe("build files", () => {
  test("serves the live build's file without reading R2", async () => {
    asked.length = 0;
    expect(await (await ask("/assets/page-new.js")).text()).toBe("new");
    expect(asked).toEqual([]);
  });

  test("serves an earlier build's file from R2", async () => {
    const response = await ask("/assets/page-old.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript");
    expect(await response.text()).toBe("old");
  });

  test("answers a file no build has with a 404 that isn't cached", async () => {
    const response = await ask("/assets/page-gone.js");
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("answers 404 where there's no bucket, and to a write", async () => {
    const preview = new Request("https://preview.example/assets/page-old.js");
    expect((await buildFile(preview, assets)).status).toBe(404);
    expect((await ask("/assets/page-old.js", files, "POST")).status).toBe(404);
  });
});
