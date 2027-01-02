// Whether Boat runs a public repo's jobs, and whether the account's plan has the job's size.
//
// Public repos: Boat refuses them unless the GitHub account allows them
// (`boat ci public <account> on`), and then only runs that both the author and whoever started the
// attempt are listed for, unless the list is empty (`--anyone`).
// https://docs.boat.dev/ci#public-repositories
//
// Sizes: boat-large and boat-xlarge need a larger plan, and Boat refuses a job below it. Accounts from
// before December 2026 keep the sizes they had, so this asks Boat which sizes the account has rather
// than going by its plan. https://docs.boat.dev/limits
//
// Nothing else limits a job there: CI jobs don't count against the plan's start limits, and one past
// its sandboxes at once starts as soon as another ends (https://docs.boat.dev/ci).
import type { RunStarters } from "../../ingest/job-starters.ts";
import { sameLogin } from "../../routing/routing.ts";
import {
  boatBlockedSizes,
  type BoatCiInstall,
  boatCiInstalls,
} from "../connections/billing/boat.ts";
import type { ProviderLimits } from "./types.ts";

export interface BoatAccount {
  /** The GitHub account's setting, or null when Boat's app isn't on it. */
  publicRepos: Pick<BoatCiInstall, "allowPublicRepos" | "publicRepoUsers"> | null;
  /** The sizes the plan doesn't include, as Boat names them. Empty when Boat didn't say. */
  blockedSizes: string[];
}

export const boat: ProviderLimits<BoatAccount> = {
  reuseMs: 60_000,

  async readAccount(ctx) {
    const account = await ctx.githubAccount();
    const [install] = account ? await boatCiInstalls(ctx, account) : [];
    if (!install) return { publicRepos: null, blockedSizes: [] };
    // The wallet that pays for this GitHub account's jobs.
    const blocked = await ctx.optional(boatBlockedSizes(ctx, install.teamId ?? "personal"));
    return { publicRepos: install, blockedSizes: blocked ?? [] };
  },

  limitsFor: (account, { label, starters }) => ({
    takesPublicRepos: takesPublicRun(account, starters),
    ...(account.blockedSizes.includes(sizeOf(label)) && { held: { reason: "size_needs_plan" } }),
  }),
};

/** Boat's name for a label's size: `large` for `boat-large/debug`, `default` for `boat`. */
const sizeOf = (label: string) =>
  label
    .toLowerCase()
    .split("/")[0]!
    .replace(/^boat-?/, "") || "default";

function takesPublicRun({ publicRepos }: BoatAccount, starters: RunStarters | undefined): boolean {
  if (!publicRepos?.allowPublicRepos) return false;
  const users = publicRepos.publicRepoUsers;
  if (users.length === 0) return true;
  const listed = (login: string) => users.some((user) => sameLogin(user, login));
  // On a first attempt, the run's author started it.
  const { startedBy, triggeredBy } = starters ?? { startedBy: null, triggeredBy: null };
  return !!startedBy && listed(startedBy.login) && listed((triggeredBy ?? startedBy).login);
}
