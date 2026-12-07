// Auto jobs on the Router page (GET /api/workspaces/:id/auto-jobs, apps/api/src/routing/auto-jobs.ts).
import type { RunnerKey } from "@relayrunner/runner-order";

/** A job whose relay hands its runner to the Router (`auto`), and what the Router page set for it. */
export interface AutoJob {
  id: number;
  repositoryId: number;
  repository: string;
  workflowPath: string;
  workflow: string | null;
  relayJob: string;
  /** vCPUs, or null for the workspace's default size. */
  size: number | null;
  /**
   * The relay's `cpus` input on its last default-branch pick. When set, it's the job's size and the
   * Router page can't change it.
   */
  cpus: number | null;
  /** The provider tried before the rest of the runner order, or null for the order as it is. */
  first: RunnerKey | null;
  /** The providers the relay names labels for, when it pins the job instead of using `auto`. */
  pinned: RunnerKey[] | null;
  updatedAt: number | null;
  lastSeenAt: number;
  /**
   * Whether the signed-in user may change it: owners and admins, and anyone who can push to its
   * repo. Added by the route, per reader.
   */
  canEdit: boolean;
}

/** The workspace's default size for auto jobs, in vCPUs, and its auto jobs. */
export interface AutoJobs {
  size: number;
  jobs: AutoJob[];
}
