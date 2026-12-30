// Whether Boat runs a public repo's jobs. Boat refuses them unless the GitHub account allows them
// (`boat ci public <account> on`), and then only runs that both the author and whoever started the
// attempt are listed for, unless the list is empty (`--anyone`).
// https://docs.boat.dev/ci#public-repositories
//
// Nothing else limits a job there: CI jobs don't count against the plan's start limits, and one past
// its sandboxes at once starts as soon as another ends (https://docs.boat.dev/ci).
import type { RunStarters } from "../../ingest/job-starters.ts";
import { sameLogin } from "../../routing/routing.ts";
import { type BoatCiInstall, boatCiInstalls } from "../connections/billing/boat.ts";
import type { ProviderLimits } from "./types.ts";

export interface BoatAccount {
  /** The GitHub account's setting, or null when Boat's app isn't on it. */
  publicRepos: Pick<BoatCiInstall, "allowPublicRepos" | "publicRepoUsers"> | null;
}

export const boat: ProviderLimits<BoatAccount> = {
  reuseMs: 60_000,

  async readAccount(ctx) {
    const account = await ctx.githubAccount();
    const [install] = account ? await boatCiInstalls(ctx, account) : [];
    return { publicRepos: install ?? null };
  },

  limitsFor: (account, { starters }) => ({ takesPublicRepos: takesPublicRun(account, starters) }),
};

function takesPublicRun({ publicRepos }: BoatAccount, starters: RunStarters | undefined): boolean {
  if (!publicRepos?.allowPublicRepos) return false;
  const users = publicRepos.publicRepoUsers;
  if (users.length === 0) return true;
  const listed = (login: string) => users.some((user) => sameLogin(user, login));
  // On a first attempt, the run's author started it.
  const { startedBy, triggeredBy } = starters ?? { startedBy: null, triggeredBy: null };
  return !!startedBy && listed(startedBy.login) && listed((triggeredBy ?? startedBy).login);
}
