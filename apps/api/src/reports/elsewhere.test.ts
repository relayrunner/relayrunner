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

const FIVE = [2, 3, 4, 5, 6].map((id) => account(id, 10, 2));

test("rounds other accounts' share to 5%", () => {
  expect(share(FIVE)).toBe(20);
  expect(share([...FIVE.slice(1), account(2, 10, 3)])).toBe(20);
});

test("leaves out the viewer's own jobs, and other providers and platforms", () => {
  const rest = [
    account(ME, 1000, 1000),
    { ...account(7, 50, 50), platform: "linux" },
    { ...account(8, 50, 50), provider: "depot" },
  ];
  expect(share([...FIVE, ...rest])).toBe(20);
});

test("says nothing with too few other accounts, or too few of them affected", () => {
  expect(share(FIVE.slice(1))).toBeNull();
  expect(share([...FIVE.slice(1), account(ME, 10, 2)])).toBeNull();
  const two = FIVE.map((each, index) => (index < 2 ? each : account(each.installationId, 10, 0)));
  expect(share(two)).toBeNull();
});

test("says nothing when it hardly happens", () => {
  expect(share(FIVE.map((each) => account(each.installationId, 50, 1)))).toBeNull();
});

test("one busy account can't decide the number", () => {
  // 50 of its jobs count, none missed: 10 of 100.
  expect(share([...FIVE, account(7, 10_000, 0)])).toBe(10);
});

test("counts jobs the runner failed in setup, and any that waited, as not started", () => {
  // Each: 8 ran, 3 of them failing in setup, and 2 more that people cancelled while they waited.
  const failing = FIVE.map((each) => ({ ...each, failedSetup: 3, missed: 4 }));
  expect(share(failing)).toBe(20);
  // 7 of 12.
  expect(share(failing, "not-started")).toBe(60);
});
