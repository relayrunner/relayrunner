// Boat's public-repo setting, for the Router's Boat step on a public repo's job. Boat refuses
// public repos' jobs unless the GitHub account allows them (`boat ci public <account> on`), and
// then only runs that both the author and whoever started the attempt are listed for, unless the
// list is empty (`--anyone`). https://docs.boat.dev/ci#public-repositories
//
// The setting comes from Boat's own `GET /api/v1/ci?account=`, read with the workspace's Boat
// connection. Without one, or when the read fails, the step skips the job as before, since Boat
// would refuse it and the job would sit queued.
import type { Db } from "../../db/index.ts";
import { boatCiInstalls } from "./billing/boat.ts";
import { readWithBoat } from "./boat-limits.ts";
import type { OAuthEnv } from "./boat-oauth.ts";

/** A GitHub account's public-repo setting on Boat. */
export interface BoatPublicRepos {
  allow: boolean;
  /** The GitHub users whose runs may use Boat; empty means anyone. */
  users: string[];
}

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
  const install = installs?.[0];
  return install ? { allow: install.allowPublicRepos, users: install.publicRepoUsers } : null;
}

type Starter = { login: string } | null;

/** Whether Boat would run a public repo's job, by the account's setting and who started it. */
export function boatTakesPublicRun(
  setting: BoatPublicRepos | null,
  // Who started the run (`github.actor`) and this attempt (`github.triggering_actor`).
  { startedBy, triggeredBy }: { startedBy: Starter; triggeredBy: Starter },
): boolean {
  if (!setting?.allow) return false;
  if (setting.users.length === 0) return true;
  const listed = (login: string) =>
    setting.users.some((user) => user.toLowerCase() === login.toLowerCase());
  // A first attempt's triggering actor is the run's own.
  const starter = triggeredBy ?? startedBy;
  return !!startedBy && !!starter && listed(startedBy.login) && listed(starter.login);
}
