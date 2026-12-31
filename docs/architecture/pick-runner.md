# Pick runner

**Covers:** `apps/api/src/durable-objects/pick-runner.ts`, `apps/api/src/routing/repo-runner.ts` (`mintRepoFirst`), `apps/api/src/github/runners-api.ts` (`runnerScope`, `generateJitConfig`, `deleteRunner`, `DEFAULT_RUNNER_GROUP_ID`, runner groups), `apps/api/src/github/installations.ts` (`installationRunnerScope`), `apps/api/src/routing/runner-protocol.ts`, and the `queued` path in `apps/api/src/ingest/webhook-queue.ts`.

## What it does

The pick runner is how RelayRunner gets hold of a `relay` job. Every relay job asks for `runs-on: relayrunner`, and GitHub only hands a job to a runner registered with a matching label. So for each queued relay job, the gateway registers its own one-job runner with the `relayrunner` label, claims the job, and completes it with a `runner` output. It never runs a step.

The pick runner is the piece that decides, so it has to get the job before anything can be chosen. If GitHub never offers the relay job to the pick runner, nothing is routed: no machine, no GitHub-hosted runner, no Blacksmith. The relay job just stays queued.

## What a runner is to GitHub

To GitHub, a self-hosted runner is two things:

1. **A registration record** on the job's repo: a name and labels. When the org refuses repo-level runners, the record lives in the org instead, in the one runner group it belongs to (see [Where it registers](#where-it-registers)).
2. **Whoever holds that record's credentials and asks GitHub for work.** Normally that's GitHub's runner program on a machine. GitHub doesn't check what's on the other end, only that it speaks the runner protocol.

The pick runner uses exactly that. Nothing is provisioned and no VM starts. The gateway makes one API call that creates the record and returns its credentials. The group is a field of that call (`runner_group_id`), so the runner is born in the group and is never added to it later. A Durable Object then holds the credentials and polls GitHub the way the runner program would.

```mermaid
flowchart LR
  subgraph repo["Your repo"]
    R["relay job<br/>runs-on: relayrunner"]
    Rec["Runner record on the repo<br/>relayrunner-pick-1234<br/>label relayrunner"]
  end
  subgraph gh["GitHub org"]
    Q["Job queue<br/>relay, needs label relayrunner"]
    subgraph def["Default runner group (private repos only)"]
      Mac["Atticus's Mac<br/>label self-hosted"]
    end
  end
  subgraph gw["Gateway (Cloudflare Worker)"]
    P["PickRunner Durable Object<br/>holds the JIT credentials"]
  end
  R -- "1. queued" --> Q
  Q -- "2. workflow_job webhook" --> P
  P -- "3. create a runner on the job's repo<br/>repos/{owner}/{repo}/.../generate-jitconfig" --> Rec
  P -- "4. poll for work as that runner" --> Rec
  Q -. "5. offered when the label matches<br/>(groups don't apply on a repo)" .-> Rec
  P -- "6. complete the relay with a runner output" --> R
```

Compared with a vanilla self-hosted runner:

|                      | Vanilla runner (e.g. a Mac)                       | Pick runner                                    |
| -------------------- | ------------------------------------------------- | ---------------------------------------------- |
| Registered by        | `./config.sh` with a registration token           | `generate-jitconfig` API call from the gateway |
| Group chosen         | At config time (Default unless another is picked) | None: it's on the repo (org fallback: Default) |
| Asks GitHub for jobs | The runner program on the machine                 | A Durable Object in the Worker                 |
| Lives                | Until removed                                     | One job, or 4 minutes                          |
| Runs job steps       | Yes                                               | No, it only sets the `runner` output           |

## Step by step

Each step below zooms into one numbered arrow of the map above.

### 1. The relay job is queued

```mermaid
flowchart LR
  subgraph repo["Your repo"]
    W["Workflow run starts"] --> R["relay job<br/>runs-on: relayrunner"]
  end
  subgraph gh["GitHub org"]
    Q["Job queue<br/>relay, needs label relayrunner"]
    subgraph def["Default runner group"]
      Mac["Atticus's Mac<br/>label self-hosted"]
    end
  end
  R -- "queued" --> Q
  Q -. "no runner has the label yet" .-> def
```

The `relay` job comes from `relay.yml` in [relayrunner/actions](https://github.com/relayrunner/actions) and asks for `runs-on: relayrunner`. GitHub looks for a runner that has every label the job asks for. No runner has `relayrunner` yet, so the job waits in the queue. GitHub keeps a self-hosted job queued for up to 24 hours.

### 2. GitHub tells the gateway

```mermaid
flowchart LR
  GH["GitHub<br/>workflow_job: queued<br/>labels: relayrunner"] -- "webhook" --> I["Webhooks Worker"]
  I --> CQ["Cloudflare Queue"]
  CQ --> C{"API queue consumer:<br/>label relayrunner?"}
  C -- "yes" --> P["Start PickRunner<br/>named after the job id"]
  C -- "no" --> O["Other paths<br/>(machine routes, Activity)"]
```

The App gets a `workflow_job` webhook with `action: queued` and the job's labels. The Webhooks Worker puts it on a Cloudflare Queue. The consumer in `apps/api/src/ingest/webhook-queue.ts` starts a `PickRunner` Durable Object named after the job id. `start()` is idempotent, so a redelivered webhook does nothing.

### 3. The gateway creates a runner on the job's repo

```mermaid
flowchart LR
  P["PickRunner"] -- "1. App JWT for an<br/>installation token" --> API["GitHub REST API"]
  P -- "2. POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig<br/>name: relayrunner-pick-1234<br/>labels: relayrunner" --> API
  subgraph repo["The job's repo"]
    Rec["Runner relayrunner-pick-1234<br/>label relayrunner"]
  end
  API -- "creates" --> Rec
  API -- "3. returns encoded_jit_config<br/>(this runner's credentials)" --> P
```

This is where the runner comes into existence. It's created on the job's repo, outside any runner group, so it can only be offered that repo's jobs. The response's `encoded_jit_config` holds the runner's identity and an RSA key. Whoever holds it can act as that runner, for one job.

If GitHub refuses the repo endpoint, the call goes to `/orgs/{org}/actions/runners/generate-jitconfig` with `runner_group_id: 1` instead, and the runner is created **inside** the Default group (`DEFAULT_RUNNER_GROUP_ID` in `apps/api/src/github/runners-api.ts`). See [Where it registers](#where-it-registers).

### 4. The PickRunner connects as that runner

```mermaid
sequenceDiagram
  participant P as PickRunner (acting as relayrunner-pick-1234)
  participant S as GitHub runner service

  P->>P: decode the JIT config (runner id, RSA key, service URLs)
  P->>S: signed JWT for an access token
  P->>S: open a session (runner id, name, version)
  loop 60-second long polls, up to 4 minutes
    P->>S: any job for me?
    S-->>P: nothing yet, or a job request
  end
```

No VM or runner binary is involved. The Durable Object does what GitHub's runner program does on a machine (`RunnerClient` in `apps/api/src/routing/runner-protocol.ts`). It signs a JWT with the RSA key to get an access token, opens a session, and long-polls for work. It reports the newest official runner version, because GitHub won't send jobs to an old one. The version comes from the releases the hourly cron saves in the database (`apps/api/src/machines/runner-releases.ts`), so a pick doesn't wait on github.com for it.

### 5. GitHub decides whether to offer the job

```mermaid
flowchart TD
  J["Queued relay job"] --> L{"Does the runner have<br/>every runs-on label?"}
  L -- "no" --> N["Not offered"]
  L -- "yes" --> G{"Repo runner, or its<br/>group allows this repo?"}
  G -- "no, e.g. an org fallback runner,<br/>a public repo, Default blocks public" --> N
  G -- "yes" --> O["Offered to relayrunner-pick-1234"]
  N --> T["After 4 minutes the PickRunner deletes its runner<br/>and logs no-job; the relay stays queued"]
```

Both checks must pass. The group check only applies to an org fallback runner, and is explained in [Who gets the job](#who-gets-the-job-labels-and-runner-groups). GitHub may offer **any** queued job that passes them: another relay in the same repo, or, for an org fallback runner, another repo's relay. So the PickRunner always takes the repo and run from the job it claimed, not from the webhook that woke it.

### 6. The PickRunner answers the job

```mermaid
flowchart LR
  M["Claimed job message<br/>steps, repo, run, relay inputs"] --> C{"Only RelayRunner<br/>check steps?"}
  C -- "yes" --> K["Run the checks here<br/>complete as passed or failed"]
  C -- "no" --> R["Workspace Router<br/>walks the runner order"]
  R --> D["Complete the relay<br/>output runner=label,<br/>or fail with a reason"]
  D --> T["test job queues on<br/>runs-on: that label"]
  K --> X["GitHub removes the JIT runner"]
  D --> X
```

The PickRunner claims the job and completes it without running any steps. A job made only of `relayrunner/actions/checks/*` steps is answered as a check (`apps/api/src/checks/native-checks.ts`). Its job id is saved in `native_check_job`, because a check has no routing decision and would otherwise look like a relay that lost one, which stops the run's stuck and failed jobs from being re-run (`apps/api/src/routing/native-check-jobs.ts`). Otherwise the workspace's Router picks a runner (see routing), and the relay completes with a `runner` output or fails with a reason. The decision is recorded for the Activity page.

GitHub queues the job the relay routed as soon as the relay is answered, often before the decision is recorded. A job on a hosted provider's label is only watched (`ProviderTakeover`, which moves it when the provider doesn't start it) when the run has a decision for that label, so its `queued` webhook can come too early to start the watch. The PickRunner covers that with a handoff (`apps/api/src/routing/pick-handoff.ts`), which it stores before it answers. After the answer it records the decision, then starts the watch for each stored job that's still queued on a label it answered. Jobs that queued before the answer named the label themselves, so they're left alone. If any of it fails, the PickRunner tries again after 30 seconds, then less often, for up to a day, and it removes the handoff once everything is done. When a deploy or an error hid whether GitHub took the answer, it asks GitHub whether the relay succeeded first. When jobs queued while the answer was still being retried, it asks GitHub when the relay completed, and leaves the ones from before then alone.

GitHub hands a job over once, and the token that answers it is only in the PickRunner's memory, so a claimed job can't be left to a later try. GitHub ends a claimed job as failed after 10 minutes unless its runner renews it, which the PickRunner doesn't. While it picks, D1 reads are retried for up to 8 minutes instead of about a second (`outlastOverload` in `apps/api/src/db/retry.ts`), and the Router keeps to the same deadline. When the call to the Router itself fails on Cloudflare's side, such as its object being unreachable, the PickRunner asks again until that deadline (`retryObjectCall`). Every try carries the same `routeId`, the id of the route, place in line or label the job gets, and the Router keeps each answer by it for 10 minutes. So a job whose answer got lost is still routed and counted once, and a try that was cut off midway doesn't leave a second machine or balance hold behind. If the pick still fails, the job completes as failed with a message to re-run it, and a `pick.errored` line has the cause. That pick posts no **RelayRunner: couldn't route** check, because no decision was recorded for a re-run to clear it by. A deploy that stops the PickRunner after the claim still leaves the job in progress until GitHub ends it.

The answer itself is retried too (`RunnerClient.complete`). When GitHub is down, unreachable or limiting calls, the same completion is sent again with backoff until 9 minutes after the claim, and each new try logs `runner.completion_retried`. A refusal (any other 4xx) ends the retries, except that a completion with annotations is first sent with fewer. After a timeout, a dropped connection or a 5xx, GitHub may have completed the job without its response arriving, and a later try is then refused because the job is over. So when the tries end without a confirmation, the PickRunner reads the job from GitHub: if it completed with the conclusion that was sent, the pick goes on as answered and the decision is saved (`pick.completion_confirmed`). Otherwise the pick ends with `result: "error"` and `unanswered: true`, and no decision is saved. Usually GitHub then ends the job as failed. The handoff keeps asking until GitHub says how the relay ended, so if GitHub did take the answer, the decision is still saved and the routed jobs are watched. No replacement runner starts for a job that was already claimed.

A JIT runner gets one job, so GitHub removes it afterwards. The PickRunner logs `relayrunner pick finished` with a `result`: `routed`, `no_runner`, `check_passed`, `check_failed`, `no-job` or `error`.

## Who gets the job: labels and runner groups

GitHub offers a queued job to a self-hosted runner only when **both** of these hold:

1. **The labels match.** The job's `runs-on` labels are all on the runner. The pick runner has exactly one label, `relayrunner`. GitHub adds no `self-hosted`, OS or arch defaults to a JIT runner, so ordinary `runs-on: self-hosted` jobs can't land on it.
2. **The runner's group allows the repo.** Every org runner lives in exactly one runner group, and the group says which repos may use its runners:
   - **Repository access:** all repos, or selected repos only.
   - **Allow public repositories:** off by default. While it's off, no public repo's job reaches any runner in the group.
   - **Workflow access:** optionally, only selected workflows.

Both rules only apply to runners registered in the org. A runner registered on a repo isn't in any runner group, so only the label matters, and it only ever gets that repo's jobs. That's why the pick runner registers on the job's repo (next section). When it falls back to the org, it registers in the **Default** group (`runner_group_id: 1`), which allows private repos only until an org admin turns on "Allow public repositories" (Organization settings → Actions → Runner groups → Default).

| Where the pick runner registers | Repo                          | Result                                     |
| ------------------------------- | ----------------------------- | ------------------------------------------ |
| The job's repo                  | any, public or private        | Pick runner claims the relay and routes it |
| Org fallback, Default group     | private, allowed by Default   | Pick runner claims the relay and routes it |
| Org fallback, Default group     | public, Default blocks public | Blocked: failed `RelayRunner` check        |

## Where it registers

Every pick runner first registers on the job's own repo (`POST /repos/{owner}/{repo}/actions/runners/generate-jitconfig`, `mintRepoFirst` in `apps/api/src/routing/repo-runner.ts`), in orgs and personal accounts alike. That needs the App's repository permission **Administration: Read & write**. Machine runners do the same (`apps/api/src/routing/machine-runner.ts`). The org's runner groups never come into it, so a public org repo's relay is answered without anyone changing a group, and Default can stay private-only for the long-lived runners an org adds (a fork PR can't target those).

GitHub refuses the repo endpoint (a 4xx) when an org installation hasn't accepted Administration, or when the org's Actions policy only allows org-level runners. Then the pick falls back to the installation's own scope (`installationRunnerScope`: the org for an org installation), logs `relayrunner pick runner registered on the org`, and, on the first runner for the job, checks the Default group first (see failure modes). A personal account has no org to fall back to, so a refusal there is an error. The App has to be public for a personal account to install it at all. See [docs/github-app.md](../github-app.md) for that and the permissions.

What a repo runner changes:

- **Only the label matters.** A repo runner isn't in any runner group, so there's no group check before registering and no blocked-relay check run. GitHub still asks for a `runner_group_id`, and only accepts Default (1).
- **Public repos get their relay answered.** No group stands in the way. Machines still never take a public repo's jobs, so the relay needs a `github` or `blacksmith` label to route to.
- **A pick runner only sees its own repo's jobs.** It can still claim a different relay job than the one it was made for, but only one from the same repo.
- **The sweep goes repo by repo.** Listing every repo would cost a call each, so the 15-minute sweep checks only repos that had a relay job in the last day, plus each org for runners that fell back (`sweepTargets` in `apps/api/src/routing/pick-sweep.ts`).
- **Existing repo runners take only their repo's jobs.** A runner someone registered on a repo can be added like an org runner (#162), in an org or a personal account. Routing only considers it for jobs from that repo, and reads its status from the repo's runner list.

## Decisions and why

- **One JIT runner per job, not a long-lived runner.** A JIT config works for a single job, so there is no runner credential to store or rotate. Nothing polls GitHub while CI is idle. Parallel relays get parallel runners, because a runner session takes one job at a time anyway. Runners that crash don't linger as offline entries. The cost is a few seconds and a couple of API calls per job, and a dependence on the `queued` webhook (see failure modes).
- **A Durable Object instead of a real runner.** Picking needs no machine, only the runner protocol, so a Worker can answer a relay in seconds without paying for a VM.
- **The pick never runs code from the job.** It only reads the job message and completes it. That is what would make it safe to expose to public repos and fork PRs, which is not true of machine runners or vanilla self-hosted runners.
- **The job's repo, not a runner group.** Registering in the org would make the customer's runner group settings decide which repos the pick can serve (Default excludes public repos by default), and using our own group would mean the App creating and editing settings in their org. A repo runner needs neither. Default remains the fallback: every org has it, including Free orgs.

## Failure modes

- **The org refuses repo-level runners, and Default leaves the repo out (public repos not allowed, private only, or a selected list without it).** GitHub would never offer the relay to an org runner. Before falling back, the PickRunner reads the Default group (`apps/api/src/routing/pick-access.ts`) and, when it leaves the repo out, registers no runner: it logs `relayrunner pick blocked`, adds a `job.unroutable` entry to Activity with the reason and the fix, posts a failed `RelayRunner` check run on the commit, and doesn't retry (the sweep skips it too). The relay job itself still stays queued on GitHub until someone cancels it or GitHub's 24-hour queue limit ends it, because only a runner GitHub hands the job to can fail it. Before this check the PickRunner logged `no-job` after 4 minutes with no explanation anywhere (relayrunner/relayrunner and relayrunner/actions on 2026-11-06, relayrunner-ci-tests on 2026-11-08). If the group can't be read, the pick goes ahead as before.
- **Org fallback, Default limited to selected workflows.** This isn't checked yet, so a workflow outside the list still fails silently with `no-job`.
- **A pick runner takes a different relay job.** GitHub matches on the label, not the job, so a runner made for one relay can be handed another one from the same repo (or, for an org fallback runner, any repo) that's waiting (often an older one). That job is answered correctly, but the runner's own job is left with nobody. When a runner finishes, it asks GitHub whether its own job is still queued and, if so, starts a replacement, up to 4 runners per job (`apps/api/src/routing/pick-attempts.ts`). Before this, one lost job stole the next job's runner, and so on, until the queue emptied (2026-11-06 to 2026-11-09).
- **A pick runner is left registered.** If closing its session or deleting it fails, GitHub keeps showing it idle and can hand it a job nobody will ever take. Failures are logged (`relayrunner pick cleanup failed`), the delete is tried twice, and the 15-minute sweep removes `relayrunner-pick-*` runners whose run has ended (`apps/api/src/routing/pick-sweep.ts`).
- **The `queued` webhook is lost, or a deploy cuts a runner off mid-wait.** The 15-minute sweep starts another runner for any relay recorded as queued for more than 5 minutes. A relay whose `queued` webhook never arrived has no row, so the sweep can't see it.
- **GitHub doesn't offer a queued relay to any of its runners.** The first runner and its replacements wait about 17 minutes in all and log `no-job`, then `pick gave up`. The 15-minute sweep then starts one more runner each time, for as long as GitHub keeps the job queued (24 hours) and the App is installed and not suspended, so the job starts once GitHub hands it over. Until it starts or ends, the sweep counts it as waiting, which keeps the `relays:unclaimed` alert open. On 2026-12-30 GitHub left 17 relays in four repos waiting this way. The sweep skipped relays that had used their 4 runners, so the jobs stayed stuck and the alert cleared too early.
- **Another runner in the org has the `relayrunner` label.** It could take relay jobs instead of the gateway. GitHub picks among matching runners, and RelayRunner doesn't prevent it.
- **GitHub sends a message the client doesn't handle.** The poll ignores anything but a job request and logs its type (`runner poll message dropped`).
- **The installation lacks "Self-hosted runners: write" on the org, or "Administration: write" on a personal repo.** `generate-jitconfig` fails, and the pick logs `result: error`. (An org that lacks Administration falls back to the org instead.) An account that installed the App before Administration was added has to accept the new permission on GitHub first.

## Code

- `apps/api/src/ingest/webhook-queue.ts`: `queued` webhooks with the `relayrunner` label start a PickRunner.
- `apps/api/src/durable-objects/pick-runner.ts`: registration, waiting, claiming, answering, cleanup, the `relayrunner pick finished` log.
- `apps/api/src/github/runners-api.ts`: `runnerScope`, `generateJitConfig`, `deleteRunner`, `runnerBusy`, `DEFAULT_RUNNER_GROUP_ID`, `listOrgRunnerGroups`, `getOrgRunnerGroup`.
- `apps/api/src/github/installations.ts`: `installationRunnerScope`, the org or repo scope for an installation.
- `apps/api/src/github/github-runners.ts`: `groupBlocksRepo`, the one rule for whether a runner group takes a repo's jobs, shared by the pick runner and routing to added runners.
- `apps/api/src/routing/pick-access.ts`: the blocked reason and the check run that explains it.
- `apps/api/src/routing/pick-handoff.ts`: recording the decision after the answer, and watching the hosted jobs that queued before it.
- `apps/api/src/routing/pick-attempts.ts`: when a runner is replaced and how pick runners are named.
- `apps/api/src/routing/pick-sweep.ts`: the 15-minute rescue for stuck relays and removal of leftover pick runners.
- `apps/api/src/routing/runner-protocol.ts`: `RunnerClient` (session, poll, claim, complete) and `decodeJitConfig`.
- `apps/api/src/checks/native-checks.ts`: jobs answered as checks instead of routed.
