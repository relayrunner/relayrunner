// The dev preview's Overview report (GET /api/overview), with the sample Signals page's signals.
import type { OverviewReport } from "@relayrunner/api-types";
import { DAY_MS } from "@/lib/job-times";
import { sampleSignals } from "./signals";

export function sampleOverview(days: number): OverviewReport {
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const starts = Array.from({ length: days }, (_, i) => today - (days - 1 - i) * DAY_MS);
  const dayOfMonth = (at: number) => new Date(at).getUTCDate();
  // Weekdays busy, weekends quiet, a release crunch ten days ago.
  const load = (at: number, i: number) => {
    const weekend = [0, 6].includes(new Date(at).getUTCDay());
    const crunch = Math.max(0, 1 - Math.abs(days - 1 - i - 10) / 3);
    return (weekend ? 0.45 : 1) * (1 + 0.15 * Math.sin(i * 1.7)) * (1 + 1.6 * crunch);
  };
  // Included minutes run out a few days into each month.
  // The range starts with its month's allowance already used, unless it starts on the 1st.
  let usedThisMonth = Infinity;
  const byDay = starts.map((at, i) => {
    if (dayOfMonth(at) === 1) usedThisMonth = 0;
    const l = load(at, i);
    const cost = 38 * l;
    const cover = Math.min(cost, Math.max(0, 60 - usedThisMonth));
    usedThisMonth += cost;
    return {
      day: at,
      p50Ms: Math.round((140 + 25 * Math.sin(i * 1.3) + 30 * (l - 1)) * 1000),
      p95Ms: Math.round((520 + 70 * Math.sin(i * 0.8) + 240 * (l - 1)) * 1000),
      jobs: Math.round(310 * l),
      spend: Math.round((cost - cover) * 100) / 100,
      covered: Math.round(cover * 100) / 100,
    };
  });
  const total = byDay.reduce((s, d) => s + d.spend, 0);
  const covered = byDay.reduce((s, d) => s + d.covered, 0);
  const scale = days / 30;
  const signals = sampleSignals(days);
  const pick = ["queue-waits", "no-concurrency", "flaky-jobs", "short-jobs"];
  return {
    days,
    byDay,
    jobTime: { p50Ms: 152_000, p95Ms: 610_000 },
    spend: {
      total: Math.round(total * 100) / 100,
      covered: Math.round(covered * 100) / 100,
      previous: Math.round(total * 0.83 * 100) / 100,
    },
    runners: [
      { runner: "machine", share: 0.52, minutes: 6600, jobs: 4900, cost: 0, included: null },
      {
        runner: "blacksmith",
        share: 0.21,
        minutes: 2670,
        jobs: 1980,
        cost: 21.4,
        included: { usedUsd: 12, allowanceUsd: 12, minutes: 3000 },
      },
      { runner: "depot", share: 0.15, minutes: 1900, jobs: 1410, cost: 7.6, included: null },
      {
        runner: "github",
        share: 0.12,
        minutes: 1530,
        jobs: 1110,
        cost: 12.2,
        included: { usedUsd: 9.4, allowanceUsd: 12, minutes: 2000 },
      },
    ].map((r) => ({
      ...r,
      minutes: Math.round(r.minutes * scale),
      jobs: Math.round(r.jobs * scale),
      cost: Math.round(r.cost * scale * 100) / 100,
    })),
    repositories: [
      { repository: "acme/web", cost: 233, minutes: 5200 },
      { repository: "acme/api", cost: 131, minutes: 3100 },
      { repository: "acme/mobile", cost: 73, minutes: 1900 },
      { repository: "acme/infra", cost: 29, minutes: 800 },
    ].map((r) => ({
      ...r,
      cost: Math.round(r.cost * scale * 100) / 100,
      minutes: Math.round(r.minutes * scale),
    })),
    otherRepositories: null,
    signals: pick.flatMap((id) => signals.signals.filter((s) => s.id === id)),
    signalCount: signals.signals.length,
  };
}
