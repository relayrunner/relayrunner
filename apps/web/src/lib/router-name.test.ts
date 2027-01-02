import { expect, test } from "vitest";
import { freeName } from "./router-name";

test("a used name gets the next free number", () => {
  const taken = [{ name: "node" }, { name: "node-2" }, { name: "docker-2" }];
  expect(freeName("node", taken)).toBe("node-3");
  expect(freeName("docker", taken)).toBe("docker");
});
