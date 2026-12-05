import type { RepoChecksView, RepoLookup } from "../repo-checks.ts";

/** Example repo checks for the dev preview's Settings › GitHub page. */
export function sampleRepoChecks(): RepoChecksView {
  const none = {
    error: null,
    prTitle: null,
    prDescription: null,
    lint: null,
    failingTestsComment: true,
  };
  return {
    repositories: [
      {
        ...none,
        repository: "acme/api",
        path: ".github/relayrunner.yml",
        prTitle: { types: [] },
        prDescription: { minLength: 50 },
        lint: { tools: ["oxlint", "typos"], paths: [] },
      },
      {
        ...none,
        repository: "acme/docs",
        path: "relayrunner.yml",
        prTitle: { types: ["docs"] },
        failingTestsComment: false,
      },
      {
        ...none,
        repository: "acme/web",
        path: ".github/relayrunner.yml",
        error: 'checks: Unrecognized key: "pr-titel"',
      },
    ],
    // A big account: only the most recently active repos are read.
    checked: 30,
    total: 358,
    lintAvailable: false,
  };
}

/** A repo looked up by name: `acme/missing` isn't seen, `acme/plain` has no file. */
export function sampleRepoLookup(name: string): RepoLookup {
  const repository = name.includes("/") ? name : `acme/${name}`;
  if (repository === "acme/missing") return { repository: null, checks: null };
  if (repository === "acme/plain") return { repository, checks: null };
  return {
    repository,
    checks: {
      repository,
      path: "relayrunner.yml",
      error: null,
      prTitle: { types: [] },
      prDescription: null,
      lint: null,
      failingTestsComment: true,
    },
  };
}
