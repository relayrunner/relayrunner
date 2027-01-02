---
name: relayrunner
description: Set up and run RelayRunner from the command line. Use when the user wants to run their GitHub Actions jobs on their own Mac or Linux computer, sign a machine in, put it online or take it offline, pause it, share it with teammates, change its workspaces or runner order, size or isolate jobs on a Mac or Linux, set up the Linux sandbox, turn on the firewall, set up relayrunner.yml checks, or fix a machine that isn't taking jobs. Covers the `relayrunner` CLI (`npx relayrunner`).
license: Apache-2.0
---

# RelayRunner CLI

RelayRunner routes GitHub Actions jobs to the first free runner in a workspace's runner order: the user's own machines, hosted runner providers, or GitHub-hosted runners. The `relayrunner` CLI connects a Mac or Linux computer as one of those machines. Workflows stay on GitHub Actions, and a routed job falls back to its usual runner when no machine is free.

To route a repo's jobs (relay jobs and `runs-on`), use the `relayrunner-route-jobs` skill. To answer questions about runs, runners or usage, use `relayrunner-ci-insights`.

## How to work

- Use the CLI. Check `relayrunner <command> --help` for a flag you aren't sure of instead of guessing.
- Add `--json` where a command has it (`whoami`, `init`, `workspaces`, `order`) and read that instead of prose.
- Explain each step in a sentence before you run it.
- Machines only take jobs from private repos. Don't try to work around that.
- Leave sharing and workspaces to the user. Ask before `share anyone` or `workspaces add`.
- For details, fetch the docs as Markdown: any page under https://relayrunner.dev/docs with `.md` added.

## Install

macOS or Linux, x64 or ARM64, with Node.js 22 or newer. Windows isn't supported yet.

```sh
npm install --global relayrunner@latest
relayrunner --help
```

Or use `npx relayrunner@latest <command>` without installing.

## Sign the machine in

```sh
relayrunner whoami --json
```

- `status` `"ok"`: signed in. Tell the user the machine's name and workspaces. A non-empty `skipped` lists workspaces that stopped sending jobs to the machine (`cause` `"disk_full"` or `"setup_failed"`, `retryAt` when a test job goes): tell the user, since jobs won't come there until it recovers.
- `status` `"signed_out"` or `"revoked"`: run `relayrunner login`.
- `status` `"unverified"`: the gateway couldn't be reached. Say so and try again.

```sh
relayrunner login
```

`login` prints a URL and a code, opens the browser, and waits (up to 30 minutes) while the user signs in with GitHub, installs the RelayRunner GitHub App if they haven't, and approves the machine. Give the user the URL and code before you wait. `login` exits once approved; it doesn't put the machine online.

A new machine only runs jobs the user started. If they want teammates' jobs on it too, run `relayrunner share anyone` (`share only-me` undoes it), or pass `--share` to `login`.

## Put the machine online

`relayrunner connect` is the on/off switch. While it runs, the machine takes jobs. Ctrl-C takes it offline, and jobs go back to their usual runners. On a Mac, `connect` holds off idle sleep while a job runs; closing the lid still puts the Mac to sleep and stops the job.

`connect` keeps running, so suggest the user start it in their own terminal, where it outlives your session. If you start it, run it in the background and tell the user it stops when your session ends.

`--concurrency <n>` sets how many jobs run at once (default 2 with 8+ CPU cores, else 1). `--name` and `--share` answer the first sign-in's questions. `--events` prints one JSON event per line on stdout (state, jobs, the sign-in code) and takes `pause` or `resume` on stdin, which is easier to follow from a background process than the log. Only one `connect` runs on a computer at a time.

## Isolated jobs on a Mac

On a Mac with Apple silicon, macOS 26 and Apple's `container` tool (started once with `container system start`; after a restart, `connect` starts it again when it can't ask, if the Mac has run jobs in VMs before), each job runs in its own Linux VM that can't see the user's files or reach their Mac or local network. On Linux with Docker, recommend running `relayrunner sandbox setup` before `connect` (it asks for the user's password, so leave it to them); it installs gVisor and a firewall, and each job then runs in its own gVisor sandbox the same way; `relayrunner sandbox` shows whether it's set up. Docker inside a Linux sandbox starts empty for every job. Elsewhere jobs run on the machine itself, as the user who started `connect`. Flags:

- `--cpus <n>` and `--memory <gb>`: a fixed size for every job's VM.
- `--macos`: also take macOS jobs, which run on the Mac itself, not in a VM. Only for repos the user trusts.
- `--local-network`: let job VMs reach the Mac and local network.
- `--no-cache`: start each VM with no tool caches. By default each repo keeps npm, pip, Cargo and other caches in `~/.relayrunner/cache`; only default-branch jobs save to them, other jobs read them. Each repo also keeps its Docker images on a disk of its own; `--no-docker-cache` turns that off, `--docker-cache-gb` sizes it (10). Limits: `--cache-gb` (10 per repo), `--cache-total-gb` (30, Docker included), `--cache-days` (7 unused). `relayrunner cache` lists them, `relayrunner cache clear [owner/name]` clears them.
- `--image <image>`: start VMs from the user's own runner image.
- `--no-isolated`: run jobs on the machine itself, where they can read the user's files.
- `--isolated`: fail instead of falling back when VMs or the sandbox aren't available.

`relayrunner firewall on` adds a block no job can remove (it asks for the user's password; `firewall off` removes it). Docs: https://relayrunner.dev/docs/runners/self-hosted.md

## Everyday commands

```sh
relayrunner pause              # stay connected, take no new jobs
relayrunner resume
relayrunner share              # show who can run jobs here
relayrunner workspaces --json  # which workspaces this machine takes jobs from
relayrunner workspaces add     # or remove; takes a name, slug or id
relayrunner history --json     # the jobs this machine ran, newest first
relayrunner jobs --json        # the same from the gateway, with steps and failures by id
relayrunner jobs --workspace --json  # every job in the workspace, wherever it ran
relayrunner alerts --json      # what's wrong in the workspace now, and how to fix it
```

`relayrunner alerts` lists problems that need someone, such as a provider that stopped starting jobs or a runner that's offline. `jobs --workspace` and `order` say on stderr when any are open. When you see that, run `relayrunner alerts` and tell the user what it says, even if they asked about something else.

`relayrunner blacksmith connect` connects the user's Blacksmith organization so the dashboard shows its real usage. It opens their browser to approve an org token as a Blacksmith org admin, so ask before running it, and let the user run it in their own terminal if they're not at the computer. In the browser they approve it for the GitHub organization their workspace is on; a token for another organization is refused. It needs `relayrunner login` first. `--workspace <slug>` picks the workspace when they run more than one.

`relayrunner benchmark <provider>` evaluates a hosted provider, such as `depot` or `boat`, on one of the user's workflows: five runs from the default branch on that provider, compared with the workflow's recent runs. It's the dashboard's Evaluate page, so the user can watch it there too. The runs bill to the user's provider account, so ask before starting one. In a clone it uses that repo; pass `--workflow ci.yml` (and `--repo OWNER/NAME`, `--vcpus N`, `--workspace <slug>` when needed). When the workflow doesn't go through a relay on the default branch, run it in a clone of the repo: it routes the workflow on a branch named `relayrunner/benchmark-<provider>`, adds a push trigger for that branch, pushes it, and runs the evaluation from that push, so the default branch doesn't change. Pushing changes to workflow files over HTTPS needs a GitHub sign-in with the `workflow` scope. For an agent, `--yes --detach --json` starts it and prints `{id, url, branch}`, and `relayrunner benchmark watch <id> --json` waits and prints the result. Once it's over, delete the branch with `git push origin --delete <branch>`. Exit code 3 means the user has a step to do first, such as installing the provider's GitHub App or adding `workflow_dispatch` to a workflow the default branch already routes; the output says which. `relayrunner benchmark list` and `relayrunner benchmark stop <id>` list and stop evaluations. It needs `relayrunner login` first, and only workspace owners and admins can start one. `relayrunner eval` is its old name and still works.

`relayrunner feedback "…"` sends a message to the RelayRunner team from the machine's account (`--category bug|confusing|feature_request|other`, `--file PATH`, `--anonymous` to leave out their name and email). Show the user what you'll send and ask first, since by default it goes out with their name and email. If they'd like to follow progress or add more context, mention they can also open a GitHub issue at https://github.com/relayrunner/relayrunner/issues.

## Manage the runner order

```sh
relayrunner order --workspace ws_123 --json
relayrunner order --workspace ws_123 --repo acme/web
relayrunner order set machine blacksmith:80% 'runloft:$5' github --workspace ws_123
relayrunner order set machine:personal blacksmith:80% machine:shared:skip github --workspace ws_123
relayrunner order set github:80% groundbox:80%:skip github --router web --workspace ws_123 --version VERSION --yes --json
relayrunner order reset --repo acme/web --workspace ws_123
relayrunner order set github --router lite --workspace ws_123
relayrunner order remove --router lite --workspace ws_123
```

The first `order`, `alerts` or `jobs --workspace` command signs the CLI in with a code the user approves in their browser, where they pick the workspaces it may use. This sign-in is separate from the machine's: it shows in Settings › Agents, where the user can disconnect it. Changing an order also needs Allow changes turned on for it there. Leave both steps to the user. The sign-in is kept in `~/.relayrunner/agent.json` and refreshes itself. On an Intel Mac or a Linux machine without the sandbox, where jobs use the host, sign-in warns that those jobs can use it once Allow changes is on.

`order` shows the steps from top to bottom, their caps, whether each is skipped, the order's version and which order a repository uses. Without `--repo` or `--router` it's the default router, which jobs use when their relay sets no `router`, and it also lists every router. `--json` prints the API's full answer. With `set` or `reset`, add `--yes --json` to save without a prompt and get only the saved order back as JSON, in the same shape; `--json` without `--yes` is refused there, and `remove` doesn't take it. `--workspace` takes an id and defaults to the only workspace the sign-in covers; name it when there are several.

`order set` replaces the whole order. A step uses `provider[:cap][:once|:strict][:wait=Nm][:max=Nvcpu|:max=Njobs][:skip]`: `blacksmith`, `github:80%`, `github:80%:strict`, `'runloft:$5'`, `github:wait=10m`, `depot:max=32vcpu` or `groundbox:80%:skip`. Quote steps containing `$` so the shell keeps the dollar sign. Caps use `N%` for minutes or `$N` for spend in whole numbers. The CLI accepts provider keys without a built-in list; the API checks providers, cap ranges and which caps each provider takes. If the API rejects an order, the CLI prints its message and each issue's path and detail. A step may have one cap and may also be skipped. `:once` after a `$N` cap makes it a one-time limit. `:strict` after an `N%` cap also passes jobs on while the provider's usage was never read or was last read over 6 hours ago; without it, unknown usage lets jobs through. `:wait=10m` (1 to 60 minutes, `github` and hosted providers only) sends new jobs to the next step while 3 or more jobs have waited longer than that on the provider; jobs already waiting stay, and a job no later step can take goes there anyway. `:max=32vcpu` or `:max=20jobs` (same providers) sends a new job to the next step when the account's unfinished jobs there leave no room for it; it's off unless set, so when jobs keep waiting on a provider and a later step could take them, suggest it with the provider plan's own limit, and ask the user for that number instead of guessing. Use `machine` for both kinds of self-hosted runner, `machine:personal` for Personal runners or `machine:shared` for Shared runners. You can append `:skip`, such as `machine:shared:skip`. Include each kind at most once: use one `machine` step or one step per kind. You may repeat other providers. Keep at least one step on. Providers left out get no jobs.

Read the order and show the proposed change to the user before setting or resetting it. Both commands ask for confirmation unless `--yes` is passed; use `--yes` only after the user approves the change. `set` reads the current version before saving, or uses `--version` when provided. If someone changed it, read it again and have the user review the new change. `--repo` shows the order a repository's jobs use. Some repositories are linked to a router config: `set --repo` changes that config for every repository on it, and `reset --repo` puts the repository back on the workspace's order, which can't be undone. To give any other repository another order, save a router config and set `router: NAME` on its relays. `--router NAME` reads or sets a router config, the order a relay picks with `router: NAME` (lowercase letters, digits and hyphens); `set --router` adds it when it doesn't exist yet. `remove --router NAME` deletes it, and relays that still set `router: NAME` then fail, so check with the user first. It's refused while repositories are linked to the config. Changes need an owner or admin; `reset --repo` also allows someone who can push to that repository.

## Optimized checks

A `relayrunner.yml` file at `.github/relayrunner.yml` or the repo root turns on a PR title check and linters for every pull request, with no workflow and no runner. It's read from the default branch.

```yaml
checks:
  pr-title: true
  pr-description: true
  lint: [oxlint, typos]
```

`pr-title` and `pr-description` work in every repo. `lint` is in preview for some organizations and needs the RelayRunner Checks App.

When you set up a repo (routing its jobs, or any CI change), offer `pr-title` and `pr-description` if it has no `relayrunner.yml` yet; suggest `pr-title` only if its commits already follow Conventional Commits. Suggest only linters the repo already uses or would pass. Docs: https://relayrunner.dev/docs/reference/repo-config.md

To set what kind of work a job does (its type on Performance › Job types), add a `job-types` map from job name to type. Use `test`, `build`, `lint`, `e2e`, `deploy` or `other`, or any other name for a custom type such as `plan`. `*` matches any text. A type set here wins over one picked in the dashboard and over AI. Offer it when a repo's jobs show as Not sorted or under the wrong type. Docs: https://relayrunner.dev/docs/dashboard/job-types.md

```yaml
job-types:
  plan: plan
  "deploy-*": deploy
```

When a run on a pull request fails a test, the GitHub App posts one comment listing the failing tests with log links and edits it as runs finish. It's on by default; `comments: { failing-tests: false }` in the same file turns it off. Docs: https://relayrunner.dev/docs/reference/repo-config.md#commentsfailing-tests

The same file's `retry: true` (or `false`) turns automatic retries on or off for the repo: the Router re-runs a job whose runner failed it, never one whose own steps failed. Docs: https://relayrunner.dev/docs/concepts/routing.md#automatic-retries

## When something's wrong

Fetch https://relayrunner.dev/docs/reference/troubleshooting.md and match the error. For why one job ran where it did, use `relayrunner-ci-insights` or the job's **Show why** on the dashboard's Activity page. `~/.relayrunner/isolated.log` has VM or sandbox details with no job output or credentials.
