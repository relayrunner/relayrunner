import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BUILD_HEADER } from "./build-header.ts";
import { loadsNewBuild, noteBuild } from "./build.ts";

const answer = (build?: string) =>
  new Response(null, { headers: build ? { [BUILD_HEADER]: build } : {} });

beforeEach(() => vi.stubGlobal("document", { querySelector: () => ({ content: "one" }) }));
afterEach(() => {
  noteBuild(answer("one"));
  vi.unstubAllGlobals();
});

test("changing page loads the new build once an answer comes from one", () => {
  noteBuild(answer("one"));
  expect(loadsNewBuild("/usage", "/router")).toBe(false);
  noteBuild(answer("two"));
  expect(loadsNewBuild("/usage", "/router")).toBe(true);
});

test("a filter on the same page stays in the tab", () => {
  noteBuild(answer("two"));
  expect(loadsNewBuild("/usage", "/usage")).toBe(false);
});

test("the latest answer counts, and one without a build says nothing", () => {
  noteBuild(answer("two"));
  noteBuild(answer());
  expect(loadsNewBuild("/usage", "/router")).toBe(true);
  noteBuild(answer("one"));
  expect(loadsNewBuild("/usage", "/router")).toBe(false);
});
