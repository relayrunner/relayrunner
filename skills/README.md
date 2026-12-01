# Agent skills

Skills that teach coding agents to use RelayRunner: `relayrunner` for the CLI, `relayrunner-route-jobs` for routing a repo's jobs, and `relayrunner-ci-insights` for reading your CI through the MCP server. Install them with the [skills CLI](https://skills.sh):

```sh
npx skills add relayrunner/relayrunner
```

See [Set up with an agent](https://relayrunner.dev/docs/get-started/agents#install-the-skills) for what each one does. The [MCP server](https://relayrunner.dev/docs/reference/mcp#skills) serves the same files at `skill://<name>/SKILL.md`, so a new file here also needs a line in `apps/agents/src/skills.ts`. The Claude Code and Codex plugin in [`plugins/claude/relayrunner`](../plugins/claude/relayrunner) carries a copy: run `pnpm plugin-skills:sync` after you change a skill. See [docs/agent-plugin.md](../docs/agent-plugin.md).

These are for people who use RelayRunner; skills for working on this repo live in `.agents/skills`.
