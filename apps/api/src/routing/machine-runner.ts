import {
  deleteRunner,
  generateJitConfig,
  runnerNamed,
  type RunnerScope,
} from "../github/runners-api.ts";
import { mintRepoFirst, refusedStatus } from "./repo-runner.ts";
import { machineRunnerName } from "@relayrunner/machine-protocol";
import { routeLabel } from "./labels.ts";
import { type Route } from "./routing.ts";

/** The name of the runner a machine runs for a route. No other route or attempt has it. */
export const runnerName = (route: Pick<Route, "id" | "machineName" | "runAttempt">) =>
  machineRunnerName(route.machineName, route.id, route.runAttempt);

/**
 * The runner GitHub has under a route's runner name and where it's registered, or null. For a
 * registration that was cut off before its answer was stored.
 */
export async function registeredRunner(
  token: string,
  { repo, name }: { repo: string; name: string },
  fallbackScope: () => Promise<RunnerScope>,
): Promise<{ id: number; scope: RunnerScope } | null> {
  const onRepo: RunnerScope = { kind: "repo", repo };
  const id = await runnerNamed(token, onRepo, name);
  if (id !== null) return { id, scope: onRepo };
  const scope = await fallbackScope();
  if (scope.kind === "repo") return null;
  const onOrg = await runnerNamed(token, scope, name);
  return onOrg === null ? null : { id: onOrg, scope };
}

/**
 * Mints the one-job runner a connected machine runs for a route, on the job's own repo
 * (src/routing/repo-runner.ts). GitHub gives every runner its default labels (`self-hosted`, OS, arch), so
 * an org runner would also match any queued `self-hosted` job its runner group allows, from repos
 * that never routed to this machine. A repo runner only ever gets that repo's jobs, and routing has
 * already checked the repo is private. When GitHub refuses the repo, it falls back to the org and
 * logs `machine runner registered on the org`. A runner already there under the name is one whose
 * registration was cut off, so its config is lost: it's removed, and another is minted. Returns the
 * runner and where it registered.
 */
export async function mintMachineRunner(
  token: string,
  route: Pick<Route, "id" | "machineId" | "machineName" | "repo" | "installationId" | "runAttempt">,
  fallbackScope: () => Promise<RunnerScope>,
  mint: typeof generateJitConfig = generateJitConfig,
) {
  const runner = { name: runnerName(route), labels: [routeLabel(route.id)] };
  const mintOver: typeof generateJitConfig = async (token, scope, wanted) => {
    try {
      return await mint(token, scope, wanted);
    } catch (error) {
      if (refusedStatus(error) !== 409) throw error;
      const lost = await runnerNamed(token, scope, wanted.name);
      if (lost === null) throw error;
      // GitHub refuses to remove one that's running a job, and then no other is minted.
      await deleteRunner(token, scope, lost);
      return mint(token, scope, wanted);
    }
  };
  return mintRepoFirst(token, route.repo, runner, {
    fallbackScope,
    mint: mintOver,
    log: {
      msg: "machine runner registered on the org",
      routeId: route.id,
      machineId: route.machineId,
      installationId: route.installationId,
    },
  });
}
