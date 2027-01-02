---
title: CLI
description: Every relayrunner command and flag.
---

The `relayrunner` CLI runs on macOS and Linux with Node.js 22 or newer. Run it with `npx relayrunner <command>`, or install it with `npm install --global relayrunner`. See [Install](/docs/get-started/install). On a Mac, [RelayRunner for Mac](/docs/get-started/mac-app) runs `connect` for you from the menu bar.

## `connect`

```sh
relayrunner connect
```

Puts this machine online and runs the jobs it's sent until you stop it. The first run signs the machine in. Ctrl-C takes it offline, and a job that's running stops with it. Press `p` to pause or resume.

On a Mac with Apple silicon and Apple's container tool, each job runs in its own Linux VM. Elsewhere jobs run on the machine itself. While `connect` stays open, it switches to newer GitHub runners between jobs.

Run inside a repo with no routed jobs, it offers to route them, the same as `init`.

| Flag                      | What it does                                                                 |
| ------------------------- | ---------------------------------------------------------------------------- |
| `--name <name>`           | The machine's name. Defaults to the computer's name.                         |
| `--share only-me\|anyone` | Who can run jobs on this machine.                                            |
| `--concurrency <n>`       | How many jobs to run at once. Defaults to 2 with 8+ CPU cores, else 1.       |
| `--macos`                 | Also take macOS jobs, which run on the Mac itself. Linux jobs stay in VMs.   |
| `--cpus <n>`              | CPUs for each job's VM. Defaults to an even share of the Mac's cores.        |
| `--memory <gb>`           | Memory for each job's VM. Defaults to an even share of half the Mac's.       |
| `--image <image>`         | Your own runner image for the VMs, used with the tools it has.               |
| `--local-network`         | Let jobs in VMs reach your Mac and your local network.                       |
| `--no-cache`              | Start each job's VM with no tool caches from earlier jobs.                   |
| `--cache-gb <gb>`         | Clear a repo's tool cache when it passes this size. Defaults to 10.          |
| `--cache-total-gb <gb>`   | Clear the least recently used caches past this total. Defaults to 30.        |
| `--cache-days <n>`        | Clear a repo's cache after this many days unused. Defaults to 7.             |
| `--no-docker-cache`       | Start Docker empty in each job's VM, with no images from earlier jobs.       |
| `--docker-cache-gb <gb>`  | The size of each repo's Docker disk. Defaults to 10.                         |
| `--no-isolated`           | Run jobs on the Mac itself, where they can read your files.                  |
| `--isolated`              | Stop with an error when jobs can't run in VMs, where the default falls back. |
| `--events`                | For apps that run `connect`. See [Events](#events).                          |

The VM flags apply to Macs with Apple silicon. See [Isolated jobs on a Mac](/docs/runners/self-hosted#isolated-jobs-on-a-mac).

Only one `connect` runs on a computer at a time. A second one stops and says so.

### Events

With `--events`, `connect` writes one JSON object per line to stdout and nothing else; what it would print for you goes to stderr. Send `pause` or `resume` on stdin, one per line. To go offline as Ctrl-C does, start it in its own process group and send that group SIGINT. Closing stdin also takes it offline.

```json
{
  "v": 1,
  "at": "2026-11-16T18:00:00.000Z",
  "type": "state",
  "link": "online",
  "paused": false,
  "jobs": [],
  "waiting": 1,
  "queue": [{ "repo": "acme/app", "since": 1763481600000 }],
  "spilled": [],
  "slots": 2
}
```

Event types:

- `sign-in`: the page and code to approve.
- `machine`, `state`, `offline` and `error`.
- `job-repo`, `job-result` and `job-end`, which is the job's line in [`history`](#history).
- The connection's own: `connecting`, `connected`, `disconnected`, `run`, `job`, `paused` and `waiting`.

A `state` event has:

- `waiting`: how many jobs are queued for a slot on this machine. It's also an event of its own.
- `queue`: the longest-waiting of them, each with its repo, `since` in ms, and the job's name and workflow once GitHub has said which job it is.
- `spilled`: when jobs in the last hour went to another runner because every slot was busy.
- `slots`: how many jobs the machine runs at once.

A `run` event carries `job` when the job is known: its name, workflow, repo, GitHub link and `typicalMs`, how long it usually takes on this machine.

## `login`

```sh
relayrunner login
```

Signs this machine in and exits, without putting it online. For agents and scripts. Takes `--name` and `--share` like `connect`.

## `whoami`

```sh
relayrunner whoami [--json]
```

Shows the machine, the workspaces it's in, who enrolled it, its sharing setting and whether it's online. It also lists any workspace that stopped sending jobs to the machine after one ran out of disk or several failed in setup.

## `init`

```sh
relayrunner init [--plan] [--apply <jobs>] [--exact] [--allow-deploy <jobs>] [--json]
```

Routes a repo's jobs through RelayRunner. Run it inside a checkout. See [Move your workflows over](/docs/get-started/move-over).

| Flag                    | What it does                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--plan`                | List the jobs and what would happen. Changes nothing.                                                                                                                              |
| `--apply <jobs>`        | Route these jobs without prompting: ids (`test`), `file:id` (`ci.yml:test`), or `all`.                                                                                             |
| `--exact`               | Keep each job's label under its provider's input instead of writing its [shape](/docs/reference/relay-inputs#what-the-job-needs), so only that provider and your machines take it. |
| `--allow-deploy <jobs>` | Route these jobs even though they look like deploy jobs. The machine gets their secrets and cloud access.                                                                          |
| `--json`                | Print the result as JSON.                                                                                                                                                          |

## `pause` and `resume`

```sh
relayrunner pause
relayrunner resume
```

Stops new jobs reaching this machine while it stays connected, and lets them through again. A running job finishes.

## `share`

```sh
relayrunner share               # show the current setting
relayrunner share only-me       # only jobs you started
relayrunner share anyone        # any job in the workspace
```

## `workspaces`

```sh
relayrunner workspaces                # which workspaces this machine runs jobs in
relayrunner workspaces add acme       # run jobs from Acme here too
relayrunner workspaces remove acme    # stop running Acme's jobs here
```

You pick the machine's workspaces when you approve it, and this command changes them later. `add` and `remove` take a workspace's name, slug or id, or show a list to pick from when you leave it out. Adding a workspace while sharing is `anyone` warns that anyone who can push to its private repos can run jobs on the machine.

## `history`

```sh
relayrunner history              # the last 20 jobs this machine ran
relayrunner history --limit 50
relayrunner history --json
```

Lists the jobs `connect` ran on this machine, newest first, with each one's result and how long it took. They're kept in `~/.relayrunner/history.jsonl`, the newest 500 at least. `~/.relayrunner/totals.json` counts the older jobs trimmed off it, and the Mac app reads both for its lifetime totals.

## `jobs`

```sh
relayrunner jobs                                   # the jobs this machine ran in the last week
relayrunner jobs --repo acme/web --result failed
relayrunner jobs 123456789                         # one job's steps, and why it failed
relayrunner jobs --workspace                       # every job in the workspace, wherever it ran
relayrunner jobs --workspace --workflow CI --json
relayrunner jobs 123456789 --workspace
```

Lists finished jobs newest first, with running and queued ones on top, as the gateway has them. Unlike [`history`](#history), which reads this computer's own file, they come with GitHub's steps and, for a failed job, the failed step, its annotations and the end of its log. `--limit` sets how many to show (default 50, at most 100), `--before` and `--since` take a time in milliseconds, and the list ends with the `--before` that shows older jobs.

Without `--workspace` it shows this machine's jobs and needs the machine's sign-in. With `--workspace` it shows every job in a workspace, on any runner, and each one names the runner it ran on. It takes the same filters and uses the same agent sign-in as [`order`](#order). `--workspace <id>` picks a workspace when that sign-in covers several.

## `alerts`

```sh
relayrunner alerts                    # what's wrong in the workspace now
relayrunner alerts --workspace ws_123 --json
```

Lists the workspace's open [alerts](/docs/dashboard/alerts), such as a provider that stopped starting jobs, jobs that keep waiting or a runner that's offline. Each one says when it started, how to fix it and which dashboard page helps. With `--json` it prints `{"alerts": [...]}`, which is empty when nothing is wrong.

It uses the same agent sign-in as [`order`](#order). `order` and `jobs --workspace` also say when an alert is open. They print that line to stderr, so it never ends up in their JSON.

## `order`

```sh
relayrunner order                                  # the workspace's runner order
relayrunner order --repo acme/web                  # the order acme/web's jobs walk
relayrunner order --json
relayrunner order set machine github:80% 'runloft:$5' github
relayrunner order set machine github:wait=10m depot   # new jobs go to depot while others wait on github
relayrunner order set depot:max=32vcpu github   # new jobs go to github once depot has 32 vCPU of them
relayrunner order set machine:personal github --repo acme/web
relayrunner order reset --repo acme/web            # back on the workspace's order
relayrunner order set github --router lite         # add or replace the lite router config
relayrunner order remove --router lite
relayrunner order set machine github --yes --json  # save, then print the saved order as JSON
```

Shows or replaces a [runner order](/docs/concepts/runner-order). `--repo` shows the order a repo's jobs use. If the repo is [linked to a router config](/docs/concepts/runner-order#repos-linked-to-a-router-config), `set --repo` changes that config, and `reset --repo` puts the repo back on the [default router](/docs/concepts/runner-order#the-default-router). Without either, it works on the default router. `--router` works on a [router config](/docs/concepts/runner-order#router-configs), the order a relay picks with `router: lite`: `set --router` adds it when the workspace doesn't have it yet, and `remove --router` deletes it. `relayrunner order` lists the workspace's routers at the end and says which is the default.

`order set` replaces every step. Write each step as `provider[:cap][:once|:past-free|:strict][:wait=Nm][:max=Nvcpu|:max=Njobs][:skip]`: `github:80%` stops at 80% of GitHub's included minutes, `github:80%:strict` also stops while those minutes can't be read (a [strict limit](/docs/concepts/runner-order#strict-minutes-limits)), `github:1500min` stops at 1,500 minutes, `'runloft:$5'` stops at $5 of spend this month, `'blacksmith:$5:past-free'` counts only what's spent after the provider's free minutes, `'celesto:$10:once'` stops once a $10 [one-time limit](/docs/concepts/runner-order#one-time-limits) is used, `github:wait=10m` [skips the step](/docs/concepts/runner-order#skip-a-step-when-jobs-wait) while jobs wait more than 10 minutes there, `depot:max=32vcpu` and `depot:max=20jobs` [send new jobs on](/docs/concepts/runner-order#limit-running-jobs) once that much is running or queued there, and `:skip` keeps a step in the order without sending it jobs. `machine` takes both kinds of self-hosted runner, and `machine:personal` or `machine:shared` takes one. Quote steps with `$` so your shell keeps it. Before saving, `set`, `reset` and `remove` show the change and ask you to confirm; `--yes` skips the question. With `--yes --json`, `set` and `reset` print only the order the API saved, as JSON in the same shape `order --json` reads, so a script or an agent can check the result without parsing prose. `--json` needs `--yes` there, since a command that prints JSON can't stop to ask. `remove` doesn't take `--json`.

The first `order` command signs the CLI in as an agent: approve the code in your browser and pick the workspaces it may use. It then shows in Settings › Agents, where you turn on **Allow changes** before `set`, `reset` or `remove` can save, and where you can disconnect it. `--workspace <id>` picks a workspace when the sign-in covers several. This sign-in is separate from the machine's, and is kept in `~/.relayrunner/agent.json`. See [Security](/docs/reference/security#the-clis-agent-sign-in).

## `benchmark`

```sh
relayrunner benchmark depot                                  # in a clone: pick a workflow and a size, then start
relayrunner benchmark depot --workflow ci.yml --vcpus 8      # skip the questions you've answered
relayrunner benchmark depot --workflow ci.yml --yes --json   # for scripts and CI
relayrunner benchmark watch                                  # follow the one running now
relayrunner benchmark list --provider depot                  # the last 30 days
relayrunner benchmark stop <id>
```

Evaluates a hosted provider on one of your workflows. It runs the whole workflow five times on that provider, on the same commit from the default branch (a cold cache first, then warm), and compares it with the workflow's last 20 passing runs. The runs bill to your account with the provider.

It's the same evaluation as the provider's Evaluate page in the dashboard. The command prints a link where you can follow it, and `benchmark watch` follows one you started in the dashboard. `relayrunner eval`, its old name, still works.

In a clone, the command uses that repo and the workspace on its GitHub account. `--repo` and `--workspace` pick others. It asks which machine size to run on, from the provider's sizes, with 4 vCPU picked to start with as in the dashboard. `--vcpus` skips the question. Before it starts, it may give you a step to do:

- **Install the provider's GitHub App.** On an organization, the command waits until the App is there. On a personal account, you confirm it yourself.
- **Route the workflow** with `relayrunner init`, if its jobs don't go through a relay.
- **Add `workflow_dispatch`** to the workflow. The command shows the line to add, and starts after the next push to the default branch.

When it finishes, it charts time and cost against today's runs, for the whole run and for each job. The solid part of each bar is the provider, the faded rest is what it saved, and a hatched end is what it added.

While it runs, `s` stops it and keeps the runs that finished, `o` opens it in the dashboard, and Ctrl-C leaves it running. Only workspace owners and admins can start or stop one. If this computer isn't signed in, the command signs you in first. An evaluation only sees runs from after the RelayRunner GitHub App was installed, so in a new account, route a workflow and push before evaluating it.

| Exit code | When                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 0         | All five runs passed, you stopped it after at least one passed, or `--detach` started it                                       |
| 1         | A run failed, or GitHub or RelayRunner refused it                                                                              |
| 2         | Bad flags, or `--yes` is missing off a terminal                                                                                |
| 3         | You have a step to do first: install the provider's app, route the workflow, add `workflow_dispatch`, or ask an owner or admin |
| 130       | Ctrl-C. The evaluation keeps running                                                                                           |

## `blacksmith`

```sh
relayrunner blacksmith connect
relayrunner blacksmith connect --workspace acme   # when you run more than one workspace
```

Connects your Blacksmith organization so Blacksmith's page in the dashboard shows its real usage: billable minutes and cost per day, and each job's billable minutes. You must own or administer the workspace, and the computer must be signed in (`relayrunner login`).

The command runs `blacksmith org-token create`, which opens your browser. Approve it as an admin of the Blacksmith organization, for the GitHub organization your workspace is on. A token for any other organization is refused.

Only the token goes to RelayRunner, where it's stored encrypted. The command never reads Blacksmith's saved credentials. If Blacksmith's CLI isn't installed, the command offers to download it into `~/.relayrunner/bin`, checked against the SHA-256 Blacksmith publishes (`--yes` skips the question).

To disconnect, click Remove in Blacksmith's connection settings (**Providers › Blacksmith › Manage**), then revoke the token with `blacksmith org-token revoke <id>`.

## `feedback`

```sh
relayrunner feedback "The Jobs window doesn't show yesterday's jobs"
relayrunner feedback --category bug --file report.txt
relayrunner feedback --anonymous "The menu icon stays faded"
```

Sends a message to the RelayRunner team with your name and email, so we can reply. `--anonymous` sends it without them. `--category` is `bug`, `confusing`, `feature_request` or `other` (the default). Anything that looks like a token or password is replaced before it's stored. The Mac app sends crash reports this way, after you've seen what's in them, and anonymously unless you choose to include your name and email.

To follow progress or add more context later, you can also open a [GitHub issue](https://github.com/relayrunner/relayrunner/issues).

## `cache`

```sh
relayrunner cache              # each repo's caches and their size
relayrunner cache clear        # clear them all
relayrunner cache clear acme/app
relayrunner cache --json
```

Shows or clears the [tool caches](/docs/runners/self-hosted#tool-caches) that jobs in VMs keep for each repo on a Mac.

## `firewall`

```sh
relayrunner firewall        # show whether it's on
relayrunner firewall on     # asks for your password
relayrunner firewall off
```

Turns on a firewall on your Mac for [isolated jobs](/docs/runners/self-hosted#isolated-jobs-on-a-mac). Job VMs can reach the internet, not your Mac or your local network, and no job can remove it. It stays on after a restart.

See the [changelog](/docs/changelog) for what's new.
