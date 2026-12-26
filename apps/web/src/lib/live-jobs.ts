import { api } from "./api.ts";
import type { LiveJob, LiveJobs } from "@relayrunner/api-types";
export type { LiveJob, LiveJobs };

export const NO_LIVE_JOBS: LiveJobs = { environments: [], running: [], queued: [] };

export function getLiveJobs() {
  return api<LiveJobs>("/runs/live");
}
