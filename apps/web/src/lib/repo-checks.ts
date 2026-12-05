import { api } from "./api.ts";

// The pull request checks each repo turns on in its relayrunner.yml (apps/api/src/checks/repo-checks.ts).
export interface RepoChecks {
  repository: string;
  path: string;
  // Why the file couldn't be read. When set, every check is off.
  error: string | null;
  prTitle: { types: string[] } | null;
  prDescription: { minLength: number } | null;
  lint: { tools: string[]; paths: string[] } | null;
  failingTestsComment: boolean;
}

export interface RepoChecksView {
  repositories: RepoChecks[];
  checked: number;
  total: number;
  lintAvailable: boolean;
}

// One repo looked up by name. `repository` is null when the GitHub App doesn't see it, `checks`
// when it has no relayrunner.yml.
export interface RepoLookup {
  repository: string | null;
  checks: RepoChecks | null;
}

/**
 * GET /api/workspaces/:id/repo-checks: only repos that have a relayrunner.yml, out of the most
 * recently active ones.
 */
export function getRepoChecks(workspaceId: string) {
  return api<RepoChecksView>(`/workspaces/${encodeURIComponent(workspaceId)}/repo-checks`);
}

/** GET /api/workspaces/:id/repo-checks?repo=: one repo's checks, by name or owner/name. */
export function lookupRepoChecks(workspaceId: string, repo: string) {
  return api<RepoLookup>(
    `/workspaces/${encodeURIComponent(workspaceId)}/repo-checks?repo=${encodeURIComponent(repo)}`,
  );
}

/** Each check (and comment) a repo has on, in words, such as "PR description (50+ characters)". */
export function checkLabels(repo: RepoChecks): string[] {
  const labels: string[] = [];
  if (repo.prTitle)
    labels.push(
      repo.prTitle.types.length ? `PR title (${repo.prTitle.types.join(", ")})` : "PR title",
    );
  if (repo.prDescription)
    labels.push(
      repo.prDescription.minLength > 1
        ? `PR description (${repo.prDescription.minLength}+ characters)`
        : "PR description",
    );
  if (repo.lint) labels.push(`Lint (${repo.lint.tools.join(", ")})`);
  if (repo.failingTestsComment) labels.push("Failing tests comment");
  return labels;
}
