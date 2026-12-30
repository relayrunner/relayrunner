import { expect, test } from "vitest";
import { type AccountJobs, shareElsewhere } from "./elsewhere.ts";

const MAC = { provider: "github", platform: "macos" };
const ME = 1;

// `gaveUp` of `jobs` were ones GitHub gave up on, which are missed too; the rest ran.
const account = (installationId: number, jobs: number, gaveUp: number) =>
  ({
    installationId,
    ...MAC,
    ran: jobs - gaveUp,
    failedSetup: 0,
    missed: gaveUp,
    gaveUp,
  }) satisfies AccountJobs;
const share = (accounts: AccountJobs[], trouble: "gave-up" | "not-started" = "gave-up") =>
  shareElsewhere(accounts, MAC, ME, trouble);

const FIVE = [2, 3, 4, 5, 6].map((id) => account(id, 10, 3));

test("says only which percentage other accounts' share is over", () => {
  expect(share(FIVE)).toBe(20);
  expect(share(FIVE.map((each) => account(each.installationId, 10, 10)))).toBe(20);
  // Exactly 20% isn't over it.
  expect(share(FIVE.map((each) => account(each.installationId, 10, 2)))).toBe(10);
  expect(share(FIVE.map((each) => account(each.installationId, 10, 1)))).toBeNull();
});

test("leaves out the viewer's own jobs, and other providers and platforms", () => {
  const rest = [
    account(ME, 1000, 0),
    { ...account(7, 50, 0), platform: "linux" },
    { ...account(8, 50, 0), provider: "depot" },
  ];
  expect(share([...FIVE, ...rest])).toBe(20);
});

test("says nothing with too few other accounts, or too few of them affected", () => {
  expect(share(FIVE.slice(1))).toBeNull();
  expect(share([...FIVE.slice(1), account(ME, 10, 3)])).toBeNull();
  const two = FIVE.map((each, index) => account(each.installationId, 10, index < 2 ? 10 : 0));
  expect(share(two)).toBeNull();
});

test("counts every job, so a busy account weighs as much as its jobs", () => {
  // 15 of 100, then 15 of 1,050.
  expect(share([...FIVE, account(7, 50, 0)])).toBe(10);
  expect(share([...FIVE, account(7, 1000, 0)])).toBeNull();
});

test("one busy account in trouble doesn't speak for everyone", () => {
  const calm = (count: number) => Array.from({ length: count }, (_, n) => account(100 + n, 10, 0));
  // Over half of the jobs, but the other accounts only had one bad job each.
  const oneBad = [account(2, 5000, 5000), account(3, 500, 1), account(4, 500, 1)];
  expect(share([...oneBad, ...calm(7)])).toBeNull();
  // Three accounts over it: 3 of 20, then 3 of 30.
  const three = [account(2, 5000, 5000), account(3, 10, 3), account(4, 10, 3)];
  expect(share([...three, ...calm(17)])).toBe(10);
  expect(share([...three, ...calm(27)])).toBeNull();
});

test("says nothing about runners whose system isn't known", () => {
  const other = FIVE.map((each) => ({ ...each, platform: "other" }));
  expect(shareElsewhere(other, { ...MAC, platform: "other" }, ME, "gave-up")).toBeNull();
});

test("counts jobs the runner failed in setup, and any that waited, as not started", () => {
  // Each: 9 ran, 1 of them failing in setup. GitHub gave up on 1, and people cancelled 1 more.
  const failing = FIVE.map((each) => ({ ...each, ran: 9, failedSetup: 1, missed: 2, gaveUp: 1 }));
  expect(share(failing)).toBeNull();
  // 3 of 11.
  expect(share(failing, "not-started")).toBe(20);
});
