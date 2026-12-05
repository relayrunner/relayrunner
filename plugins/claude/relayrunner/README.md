# RelayRunner plugin

Route your GitHub Actions jobs across your own machines and other runner providers, and ask your agent about your CI. The plugin bundles RelayRunner's skills and its hosted MCP server.

The plugin is this one folder. `.claude-plugin/plugin.json` is the Claude Code manifest and `.mcp.json` declares the MCP server for it. `plugin.json` and `mcp.json` are the same plugin in the Agent Plugins format that Codex reads. `skills/` is a copy of the repo's [`skills/`](../../../skills): edit those, then run `pnpm plugin-skills:sync`. See [docs/agent-plugin.md](../../../docs/agent-plugin.md) for maintaining the plugin.

## What it bundles

| Component                 | Claude Code invocation                 | Purpose                                                        |
| ------------------------- | -------------------------------------- | -------------------------------------------------------------- |
| `relayrunner` skill       | `/relayrunner:relayrunner`             | Set up machines with the CLI and run them day to day           |
| `relayrunner-route-jobs`  | `/relayrunner:relayrunner-route-jobs`  | Route a repo's jobs, and explain the jobs it skips             |
| `relayrunner-ci-insights` | `/relayrunner:relayrunner-ci-insights` | Answer questions about runners, runs and usage through the MCP |
| RelayRunner MCP server    | (tools)                                | Hosted server at `https://agents.relayrunner.app/mcp`          |

## Install

### Claude Code

```
/plugin marketplace add relayrunner/relayrunner
/plugin install relayrunner@relayrunner
```

Then run `/mcp` to sign in.

### Codex

```sh
codex plugin marketplace add relayrunner/relayrunner
codex plugin add relayrunner@relayrunner
codex mcp login relayrunner
```

## Sign in

The MCP server opens RelayRunner's sign-in in your browser. Sign in with GitHub and pick the workspaces the agent may read. It can only change settings after you turn on **Allow changes** for it under **Settings → Agents**. See [MCP server](https://relayrunner.dev/docs/reference/mcp).

## Data and network access

The plugin reaches `agents.relayrunner.app`, the hosted MCP server. It reads your workspace's runners, runs, routing and usage, and changes routing settings only where you allow it. The skills also tell your agent how to use the `relayrunner` CLI, which talks to `app.relayrunner.dev` when you run it. See the [privacy policy](https://relayrunner.dev/privacy) and [terms](https://relayrunner.dev/terms).

## Updating

In Claude Code:

```
/plugin marketplace update relayrunner
/plugin update relayrunner@relayrunner
```

Codex picks up new commits when it refreshes the marketplace.

## License

Apache-2.0, the same as this repository.
