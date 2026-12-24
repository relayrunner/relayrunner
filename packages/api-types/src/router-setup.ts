// The Router page's setup checks (apps/api/src/reports/router-setup.ts and
// github/runner-group-check.ts).
import type { HostedProviderId } from "@relayrunner/providers";

/** One workflow in one repo, over the window. */
export interface SetupWorkflow {
  repositoryId: number;
  repository: string;
  workflow: string;
  runs: number;
  /** Runs where at least one job went through a relay. */
  routedRuns: number;
  /** Its jobs, busiest first, with a matrix's legs as one job. */
  jobs: SetupJob[];
}

/** A job in a workflow, by the name GitHub shows, over the window. */
export interface SetupJob {
  name: string;
  /** Matrix legs seen (`test (18)`, `test (20)`), or 1. */
  legs: number;
  /** The runs-on label it asked for, when it asked for one. */
  label: string | null;
  runs: number;
  /** Its average time on a successful run, in whole minutes, or null with none. */
  minutes: number | null;
}

/** A repo the App can see. */
export interface SetupRepo {
  id: number;
  fullName: string;
  private: boolean;
  /** GitHub's last push, or null when it hasn't been read yet (apps/api/src/github/repo-sync.ts). */
  pushedAt?: string | null;
  /** Null, like pushedAt, until read. */
  archived?: boolean | null;
  fork?: boolean | null;
}

/** A hosted provider label the workspace's jobs ran on, and how many jobs. */
export interface LabelUse {
  key: HostedProviderId;
  label: string;
  jobs: number;
}

export interface RouterSetup {
  days: number;
  workflows: SetupWorkflow[];
  labels: LabelUse[];
  repos: SetupRepo[];
  /** Where an owner changes which repos the App sees, or null with no installation. */
  accessUrl: string | null;
}

/** Why the org's Default runner group keeps a repo's relay job from RelayRunner. */
export type RunnerGroupBlock = "public" | "private_only" | "not_selected";

export interface RunnerGroupCheck {
  groupName: string;
  /** The group's page on GitHub, where an org owner changes Repository access. */
  settingsUrl: string;
  /** Each repo the group leaves out, and why. */
  blocked: { repositoryId: number; block: RunnerGroupBlock }[];
}

/** How many jobs waited over 10 minutes on a provider in the last 7 days. */
export interface LongWait {
  key: HostedProviderId | "github";
  jobs: number;
}
