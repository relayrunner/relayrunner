import { expect, test } from "vitest";
import { newRow, savedRows, toInput } from "./telemetry-headers.ts";

const [secret, readable] = savedRows([
  { name: "authorization", hint: "1234" },
  { name: "x-dataset", hint: "aces", value: "ci-traces" },
]);

test("a save sends only what changed", () => {
  expect(toInput([secret!, readable!], true)).toEqual([
    { name: "authorization" },
    { name: "x-dataset" },
  ]);
  expect(toInput([{ ...readable!, value: " ci-logs " }], true)).toEqual([
    { name: "x-dataset", secret: false, value: "ci-logs" },
  ]);
  // Only the switch moved. The API refuses to reveal a saved secret this way.
  expect(toInput([{ ...readable!, secret: true }], true)).toEqual([
    { name: "x-dataset", secret: true },
  ]);
  expect(toInput([{ ...secret!, secret: false }], true)).toEqual([
    { name: "authorization", secret: false },
  ]);
});

test("a new host gets the values the page can read", () => {
  expect(toInput([secret!, readable!], false)).toEqual([
    { name: "authorization", secret: true },
    { name: "x-dataset", secret: false, value: "ci-traces" },
  ]);
});

test("new rows are secret, and ones without a name are left out", () => {
  expect(toInput([{ ...newRow("x-key"), value: "k" }, newRow()], true)).toEqual([
    { name: "x-key", secret: true, value: "k" },
  ]);
});
