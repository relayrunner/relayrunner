// Where jobs went for the dev preview (lib/sample/answers.ts), like GET /api/usage/flow.
import type { FlowLink, FlowRoute, RouterFlow } from "../router-flow";

// repo, route, provider, jobs and billed minutes over 30 days.
const LINKS: [string, FlowRoute, string, number, number][] = [
  ["acme/app", "first", "machine", 1320, 4870],
  ["acme/app", "first", "blacksmith", 160, 1040],
  ["acme/app", "machines", "blacksmith", 260, 980],
  ["acme/app", "limit", "github", 90, 390],
  ["acme/app", "direct", "github", 70, 170],
  ["acme/api", "first", "machine", 840, 3020],
  ["acme/api", "machines", "blacksmith", 180, 750],
  ["acme/api", "limit", "depot", 60, 330],
  ["acme/api", "direct", "blacksmith", 150, 630],
  ["acme/api", "waited", "machine", 40, 160],
  ["acme/mobile", "first", "machine", 190, 1650],
  ["acme/mobile", "machines", "github", 40, 460],
  ["acme/infra", "first", "machine", 150, 270],
  ["acme/infra", "direct", "github", 120, 210],
  ["acme/docs", "direct", "github", 400, 520],
];

// Per minute, at list price. acme/docs is public, so GitHub runs it for free.
const RATE: Record<string, number> = { machine: 0, blacksmith: 0.004, depot: 0.004, github: 0.008 };

/** Example flow over `days`. */
export function sampleRouterFlow({ from, to }: { from: number; to: number }): RouterFlow {
  const scale = (to - from) / (30 * 86_400_000);
  const links: FlowLink[] = LINKS.map(([repository, route, provider, jobs, minutes]) => {
    const billed = Math.round(minutes * scale);
    const free = repository === "acme/docs" && provider === "github";
    return {
      repository,
      route,
      provider,
      jobs: Math.round(jobs * scale),
      minutes: billed,
      cost: free ? 0 : Math.round(billed * RATE[provider]! * 100) / 100,
    };
  }).filter((link) => link.jobs > 0);
  return { from, to, links: links.sort((a, b) => b.jobs - a.jobs), unpricedJobs: 0 };
}
