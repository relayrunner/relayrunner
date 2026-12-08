import { api } from "./api.ts";
import type { RepoChecks, RepoChecksView } from "@relayrunner/api-types";
export type { RepoChecks, RepoChecksView };

/** GET /api/workspaces/:id/repo-checks: only repos that have a relayrunner.yml, by name. */
export function getRepoChecks(workspaceId: string) {
  return api<RepoChecksView>(`/workspaces/${encodeURIComponent(workspaceId)}/repo-checks`);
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
