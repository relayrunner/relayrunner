// Boat's public-repo setting, for the Router's Boat step on a public repo's job. Boat refuses
// public repos' jobs unless the GitHub account allows them (`boat ci public <account> on`), and
// then only runs that both the author and whoever started the attempt are listed for, unless the
// list is empty (`--anyone`). https://docs.boat.dev/ci#public-repositories
//
// The setting comes from Boat's own `GET /api/v1/ci?account=`, read with the workspace's Boat
// connection. Without one, or when the read fails, the step skips the job as before, since Boat
// would refuse it and the job would sit queued.
import type { Db } from "../../db/index.ts";
import type { RunStarters } from "../../ingest/job-starters.ts";
import { sameLogin } from "../../routing/routing.ts";
import { type BoatCiInstall, boatCiInstalls } from "./billing/boat.ts";
import { readWithBoat } from "./boat-limits.ts";
import type { OAuthEnv } from "./boat-oauth.ts";

/** A GitHub account's public-repo setting on Boat. */
export type BoatPublicRepos = Pick<BoatCiInstall, "allowPublicRepos" | "publicRepoUsers">;

/** `account`'s public-repo setting on the workspace's Boat, or null when it can't be read. */
export async function readBoatPublicRepos(
  env: OAuthEnv,
  db: Db,
  workspaceId: string,
  account: string,
  fetcher: typeof fetch = fetch,
): Promise<BoatPublicRepos | null> {
  const installs = await readWithBoat(
    env,
    db,
    workspaceId,
    "ci",
    (ctx) => boatCiInstalls(ctx, account),
    fetcher,
  );
  return installs?.[0] ?? null;
}

/**
 * Whether Boat would run a public repo's job, by the account's setting and who started the run
 * (`github.actor`) and this attempt (`github.triggering_actor`, the run's own on a first attempt).
 */
export function boatTakesPublicRun(
  setting: BoatPublicRepos | null,
  { startedBy, triggeredBy }: RunStarters,
): boolean {
  if (!setting?.allowPublicRepos) return false;
  const users = setting.publicRepoUsers;
  if (users.length === 0) return true;
  const listed = (login: string) => users.some((user) => sameLogin(user, login));
  return !!startedBy && listed(startedBy.login) && listed((triggeredBy ?? startedBy).login);
}
