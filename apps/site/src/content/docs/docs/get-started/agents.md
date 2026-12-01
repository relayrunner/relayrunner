---
title: Set up with an agent
description: Letting a coding agent set up RelayRunner and route your jobs for you.
---

## Install the skills

Give your agent RelayRunner's skills, so it knows the CLI, how to route jobs and how to read your CI:

```sh
npx skills add relayrunner/relayrunner
```

It works with Claude Code, Codex, Cursor and most other coding agents, and asks which ones to install for. You get three skills:

| Skill                     | What your agent can do with it                                                                     |
| ------------------------- | -------------------------------------------------------------------------------------------------- |
| `relayrunner`             | Sign a machine in, put it online, size and isolate jobs on a Mac, set up `relayrunner.yml`.        |
| `relayrunner-route-jobs`  | Route a repo's jobs with `relayrunner init`, and explain the jobs it skips.                        |
| `relayrunner-ci-insights` | Answer questions about your runners, runs and usage through the [MCP server](/docs/reference/mcp). |

Run `npx skills update` now and then to get the latest.

### Claude Code and Codex plugin

In Claude Code or Codex, install the RelayRunner plugin instead. It adds the same skills and connects the [MCP server](/docs/reference/mcp).

In Claude Code, run this inside a session, then run `/mcp` to sign in:

```text
/plugin marketplace add relayrunner/relayrunner
/plugin install relayrunner@relayrunner
```

In Codex, add the marketplace and install the plugin, then sign in to the server:

```sh
codex plugin marketplace add relayrunner/relayrunner
codex plugin add relayrunner@relayrunner
codex mcp login relayrunner
```

If your agent is connected to the [MCP server](/docs/reference/mcp#skills) and supports skills over MCP, it already has them. That page also shows how to install them by hand.

## Set up with one prompt

Without the skills, your agent can still do the whole setup: sign the machine in, pick which jobs to route, edit the workflows and show you the diff. Paste this into your agent, inside the repo's checkout:

```text
Set up relayrunner in this checkout using https://relayrunner.dev/setup.md
```

The [setup guide](/setup.md) is plain Markdown written for agents. It tells the agent to:

1. Check the machine is supported and install the CLI.
2. Sign the machine in with `relayrunner login`. You approve it in the browser.
3. Run `relayrunner init --plan --json` and go over which jobs can be routed, and why some are skipped.
4. Route the jobs you pick with `relayrunner init --apply`, offer to add [pull request checks](/docs/concepts/optimized-checks) in `relayrunner.yml`, show you `git diff`, and offer to open a PR. It doesn't commit or push until you say yes.
5. Put the machine online with `relayrunner connect`, ideally in your own terminal so it keeps running after the agent's session ends.

Every CLI command the agent uses has a `--json` flag, and every step is safe to retry.

## Let the agent see your CI

Agents can also read your workspace through the RelayRunner MCP server: runners, recent runs, where each job ran, and usage. It's read-only. See [MCP server](/docs/reference/mcp) to connect one.

## These docs, for agents

Every docs page is also available as Markdown. Add `.md` to a page's URL, or ask for it with `Accept: text/markdown`. [llms.txt](/llms.txt) lists every page, and [llms-full.txt](/llms-full.txt) has them all in one file.
