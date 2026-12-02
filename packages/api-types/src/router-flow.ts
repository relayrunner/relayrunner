// Where the workspace's jobs went (GET /api/usage/flow): each repo's jobs, by how the router placed
// them and the provider (or runner size) that ran them, for the Usage page's flow chart.

/**
 * How a job reached its runner: the first step in the order that fits it, further down the order
 * because a step that fits couldn't take it (busy or paused machines, a minutes or spend limit, a
 * provider that stopped picking up jobs), queued for a slot on a full machine, or straight to its
 * `runs-on` labels without the router.
 */
export const FLOW_ROUTES = ["first", "machines", "limit", "unhealthy", "waited", "direct"] as const;

export type FlowRoute = (typeof FLOW_ROUTES)[number];

export interface FlowLink {
  repository: string;
  route: FlowRoute;
  /** A provider id ('github', 'blacksmith', ...), 'machine' for self-hosted, or 'other'. */
  provider: string;
  /** The runner's vCPUs, when its label or machine says; null when nothing does. */
  vcpus: number | null;
  jobs: number;
  /** Minutes after rounding each job up, as the services bill. */
  minutes: number;
  /** Estimated USD at list price; 0 on self-hosted runners and for GitHub's runners in public repos. */
  cost: number;
}

export interface RouterFlow {
  /** The window read, which starts later than asked when the range reaches past RAW_RETENTION_DAYS. */
  from: number;
  to: number;
  /** One per repo, route, provider and size, most jobs first. */
  links: FlowLink[];
  /** Jobs on runner types without a known price, left out of `cost`. */
  unpricedJobs: number;
}
