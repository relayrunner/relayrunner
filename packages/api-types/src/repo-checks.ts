// The pull request checks each repo turns on in its relayrunner.yml (apps/api/src/checks/repo-checks.ts).

export interface RepoChecks {
  repository: string;
  // Where the file is, such as ".github/relayrunner.yml".
  path: string;
  // Why the file couldn't be read, or null. When set, the checks below are all off.
  error: string | null;
  prTitle: { types: string[] } | null;
  prDescription: { minLength: number } | null;
  lint: { tools: string[]; paths: string[] } | null;
  // Whether a failing run posts the comment listing failing tests (on unless the file turns it off).
  failingTestsComment: boolean;
}

export interface RepoChecksView {
  // Only repos that have a relayrunner.yml, out of the most recently active ones, most recent first.
  repositories: RepoChecks[];
  // How many repos were read, and how many the installation has.
  checked: number;
  total: number;
  // Whether lint runs for this account, which is in the lint preview or not.
  lintAvailable: boolean;
}

// GET /workspaces/:id/repo-checks?repo=: one repo looked up by name.
export interface RepoLookup {
  // The repo's owner/name as GitHub has it, or null when the installation doesn't see it.
  repository: string | null;
  // Its checks, or null when it has no relayrunner.yml (or wasn't found).
  checks: RepoChecks | null;
}
