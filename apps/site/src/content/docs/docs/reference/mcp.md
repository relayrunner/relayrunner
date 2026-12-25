---
title: MCP server
description: Let AI agents read your workspace's runners, runs and usage, and change its routing. Comes with RelayRunner's skills.
---

The MCP server lets your agent answer questions about your CI without you opening the dashboard. Where you allow it, the agent can also change your routing, such as the runner order or a job's size. It comes with RelayRunner's [skills](#skills), which tell your agent which tool answers which question.

```text
https://agents.relayrunner.dev/mcp
```

## Connect an agent

### Claude Code

Add the server, then run `/mcp` in Claude Code to sign in.

```sh
claude mcp add --transport http relayrunner https://agents.relayrunner.dev/mcp
```

Or install the [plugin](/docs/get-started/agents#claude-code-and-codex-plugin), which adds the server and the skills together. It works in Codex too.

### Claude

In Claude, open **Settings → Connectors** and choose **Add custom connector**. Name it RelayRunner, paste the URL above, then choose **Connect**.

### Cursor

Add this to `~/.cursor/mcp.json`, then choose **Connect** next to RelayRunner in Cursor's MCP settings.

```json
{ "mcpServers": { "relayrunner": { "url": "https://agents.relayrunner.dev/mcp" } } }
```

### VS Code

Add the server, then start it from the **MCP Servers** list to sign in.

```sh
code --add-mcp '{"name":"relayrunner","type":"http","url":"https://agents.relayrunner.dev/mcp"}'
```

### OpenCode

Add the server, then sign in.

```sh
opencode mcp add relayrunner --global --url https://agents.relayrunner.dev/mcp
opencode mcp auth relayrunner
```

### Other agents

Add the URL as a remote MCP server (streamable HTTP). The agent signs in with OAuth, so there's no key to paste.

### Signing in

The first time the agent uses it, your browser opens. Sign in with GitHub, pick which workspaces the agent may read, and approve it. The same steps are in the dashboard under **Settings → Agents**, where you can also see and disconnect agents. Disconnecting, or leaving a workspace, cuts the agent off at once.

## Allow changes

An agent can only read until you turn on **Allow changes** for it under **Settings → Agents**, in each workspace. Then it can change the runner order, job sizes, automatic retries, AI and skipping of stalled hosted runners, pause or resume runners, make your own machines personal or shared, and turn your own emails on or off. It still acts as you: it can't change what you can't change in the dashboard.

Every workspace change shows in **Activity** with your name and the agent's, such as "Ada set the default size for auto jobs to 4 vCPU through Claude". Agents ask you in the chat before they change something, and each change answers the previous value, so you can ask the agent to undo it. Turning Allow changes off takes effect at once. Agents can't delete anything or touch members, installs, credentials or billing.

Emails are yours alone, so an agent only changes your own, and they don't show in Activity. It changes an email about a workspace one workspace at a time, only in workspaces you gave it with Allow changes on. It can't flip the switch for every workspace at once, since that would reach workspaces it can't see.

## Agents that run on their own

Some agents run without a person at the keyboard, such as a nightly agent on Claude Managed Agents that checks why CI got slower. Their platform signs a short-lived grant for each agent, and the agent trades it for an access token, so nobody signs in and there's no key to store. This follows the [workload authorization grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/) draft.

To let them in, an owner or admin opens **Settings → Agents**, chooses **Trust an agent platform** and pastes the platform's issuer URL. For Claude Managed Agents it starts with `https://identity.anthropic.com/issuers/`. You can list agent IDs to let only those agents in. The platform then shows with your other agents, and works the same way:

- Its agents read the workspace as you, and change settings only after you turn on **Allow changes** for it.
- Each change shows in Activity with the agent's own name from its platform.
- Disconnecting it stops its agents at once.

Agents get a token for five minutes at a time, with no refresh token, and each grant works once. If you trust the same issuer in more than one place, set the platform's `aud_tenant` to the ID that Settings shows, so its agents reach the right one.

## Skills

The server ships RelayRunner's skills over MCP. Agents that support skills over MCP, such as Claude and Claude Code, load them from the server, so there's nothing to install. Each one is a resource at `skill://<name>/SKILL.md`:

| Skill                     | What it covers                                                        |
| ------------------------- | --------------------------------------------------------------------- |
| `relayrunner`             | Setting up machines with the CLI and running them day to day          |
| `relayrunner-route-jobs`  | Routing a repo's jobs, and why a job was skipped                      |
| `relayrunner-ci-insights` | Which tool answers which question, such as why a job ran where it did |

### Install them yourself

If your agent doesn't load skills from MCP servers, install them with the [skills CLI](https://skills.sh). It asks which agents to install for:

```sh
npx skills add relayrunner/relayrunner
```

Or copy a skill into your agent's skills folder by hand. For Claude Code:

```sh
mkdir -p ~/.claude/skills/relayrunner-ci-insights
curl -fsSL -o ~/.claude/skills/relayrunner-ci-insights/SKILL.md \
  https://raw.githubusercontent.com/relayrunner/relayrunner/main/skills/relayrunner-ci-insights/SKILL.md
```

Use `.claude/skills` inside a repo instead to share it with everyone who works there. Other agents take the same `<name>/SKILL.md` folder in their own skills folder. The skills live in [`skills/`](https://github.com/relayrunner/relayrunner/tree/main/skills) on GitHub; `relayrunner-route-jobs` also needs its `references` folder.

## Things to ask

- "Are my runners online, and what are they running right now?"
- "Why did my last push run on GitHub instead of my Mac?"
- "Which jobs cost the most this month?"
- "How long does the test job usually take on each runner?"
- "What's making our CI slow?"
- "How often does the deploy workflow run per day?"
- "How many CI minutes did Claude's branches use this month?"
- "Which workflows aren't routed yet?"
- "Run the e2e job on 8 vCPU." (needs Allow changes)
- "Pause my Mac until tomorrow's demo is over." (needs Allow changes)
- "Stop sending me the weekly digest for this workspace." (needs Allow changes)

## Prompts

The server also offers ready-made questions as MCP prompts. In Claude Code they're slash commands, such as `/mcp__relayrunner__ci_status`. A run prompt takes a run's GitHub URL, or uses your latest run without one.

| Prompt            | What it asks                                                |
| ----------------- | ----------------------------------------------------------- |
| `ci_status`       | Are my runners online, and does anything need attention?    |
| `explain_route`   | Where did each job of a run go, and why?                    |
| `explain_failure` | Why did a run fail: a flake, my code or the runner?         |
| `ci_costs`        | Where did my CI minutes and money go?                       |
| `speed_up_ci`     | What's making CI slow, and what would speed it up?          |
| `route_workflows` | Which workflows aren't routed yet, and how do I route them? |

## Tools

| Tool                  | What it reads                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `list_workspaces`     | The workspaces this connection can read                                                               |
| `get_workspace`       | One workspace, your role and its GitHub installation                                                  |
| `list_alerts`         | What's wrong right now, such as a provider that stopped starting jobs, and how to fix it              |
| `list_runners`        | Runners, their status, labels, pause state and current job                                            |
| `get_runner_order`    | The providers jobs are tried on, in order                                                             |
| `list_workflows`      | Recent workflows and which ones are routed                                                            |
| `list_runs`           | Workflow runs, by repo, workflow, person, branch, trigger or agent                                    |
| `get_run_jobs`        | One run's jobs and where each ran                                                                     |
| `get_run_failures`    | Why a run's jobs failed, with the end of each log (read from GitHub)                                  |
| `list_activity`       | The activity log, including where each job was routed and why                                         |
| `get_usage`           | Short jobs, round-up cost, check savings, Actions minutes, PR minutes                                 |
| `get_job_times`       | Typical job durations per runner                                                                      |
| `get_signals`         | What's making CI slow, costly or busier than it needs to be                                           |
| `get_breakdown`       | Runs, minutes, cost and failures by workflow, person, agent and more                                  |
| `get_providers`       | How each provider performed, and where the Router sent jobs                                           |
| `get_router_settings` | Auto jobs' sizes, the default size, retries, AI, stalled runners, one-time limits used and reset days |
| `get_notifications`   | Which emails you get, and in which workspaces                                                         |
| `get_provider_setup`  | How far each runner cloud is set up, and what's left                                                  |
| `connect_provider`    | Opens a provider's page in the dashboard, where you install its app or paste its token                |
| `send_feedback`       | Reports a bug, confusing result or missing tool to the RelayRunner team                               |

You don't have to ask about [alerts](/docs/dashboard/alerts). While one is open, `get_workspace`, `list_runners`, `get_runner_order`, `list_runs`, `list_activity` and `get_run_failures` include it in their answer, so an agent looking into something else can tell you about it.

When you ask an agent to connect a provider, it never asks for the token. `connect_provider` gives you a link to the provider's page in the dashboard, or asks your agent app to open it. You install the provider's GitHub App or paste its token there yourself, then tell the agent you're done. The agent can add the provider to the runner order once you agree.

These change settings, with Allow changes on:

| Tool                            | What it changes                                                         |
| ------------------------------- | ----------------------------------------------------------------------- |
| `set_runner_order`              | The providers jobs are tried on, their limits, and which are turned off |
| `reset_provider_spend`          | Starts a provider's one-time limit over at $0                           |
| `set_provider_reset_day`        | The day of the month a provider's free minutes and spend limit reset on |
| `disconnect_provider`           | Takes a runner cloud out of every runner order and deletes its token    |
| `set_default_size`              | The size auto jobs get unless they have their own                       |
| `set_job_size`                  | One auto job's size and the provider it tries first                     |
| `set_retries`                   | Automatic retries, on or off                                            |
| `set_ai`                        | AI features, on or off                                                  |
| `set_skip_stalled`              | Whether the Router skips hosted runner types that stop picking up jobs  |
| `pause_runner`, `resume_runner` | Whether jobs route to a runner                                          |
| `set_runner_sharing`            | Whether your own machine takes only your jobs or anyone's               |
| `set_notification`              | One of your own emails, on or off, one workspace at a time              |

Every tool takes an optional `workspace`, needed only when the agent can read more than one.
