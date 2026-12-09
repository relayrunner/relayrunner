import type { AutoJob, AutoJobs } from "@relayrunner/api-types";
export type { AutoJob, AutoJobs };
import { api } from "@/lib/api";

const path = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}`;

export function getAutoJobs(workspaceId: string) {
  return api<AutoJobs>(`${path(workspaceId)}/auto-jobs`);
}

/** Sets the default size for auto jobs. Owners and admins only. */
export async function setAutoSize(workspaceId: string, size: number) {
  await api(`${path(workspaceId)}/auto-size`, { method: "PUT", body: JSON.stringify({ size }) });
}

/** Sets one auto job's size and first provider. Owners, admins and people who can push to its repo. */
export async function setAutoJob(
  workspaceId: string,
  id: number,
  setting: Pick<AutoJob, "size" | "first">,
) {
  await api(`${path(workspaceId)}/auto-jobs/${id}`, {
    method: "PUT",
    body: JSON.stringify(setting),
  });
}

/** "Leave it" on the Router page's dead-end check, or false to put the job back on its list. */
export async function setDeadEndLeft(workspaceId: string, id: number, left: boolean) {
  await api(`${path(workspaceId)}/auto-jobs/${id}/dead-end`, {
    method: "PUT",
    body: JSON.stringify({ left }),
  });
}

/** The job's name as people read it: `test` for the relay job `relay-test`. */
export const autoJobName = (job: Pick<AutoJob, "relayJob">) =>
  job.relayJob.replace(/^relay[-_]/, "") || job.relayJob;
