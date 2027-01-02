# Contributing to RelayRunner

This guide covers how the repository is laid out, how to run it locally and the conventions for commits and pull requests.

## Repository layout

This is a pnpm workspace. The apps are deployed as Cloudflare Workers, except the CLI, which is published to npm.

| App                              | What it is                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| [`apps/api`](apps/api)           | The gateway: auth, workspaces, routing, the webhook queue consumer and the Durable Objects. |
| [`apps/web`](apps/web)           | The dashboard, a React SPA that reaches the API over a service binding.                     |
| [`apps/webhooks`](apps/webhooks) | Verifies GitHub webhook deliveries and queues them for the API.                             |
| [`apps/agents`](apps/agents)     | The MCP server agents connect to, read-only, at agents.relayrunner.dev/mcp.                 |
| [`apps/cli`](apps/cli)           | The `relayrunner` CLI, in Rust, that connects a machine to a workspace.                     |
| [`apps/mac`](apps/mac)           | RelayRunner for Mac, a menu bar app that runs the CLI's `connect` for you.                  |
| [`apps/site`](apps/site)         | The public site at [relayrunner.dev](https://relayrunner.dev): landing page and docs.       |

| Package                                                  | What it is                                                              |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`packages/access`](packages/access)                     | Cloudflare Access JWT checks and the gate for operator `/admin` views.  |
| [`packages/activity`](packages/activity)                 | Activity log event schemas and feed types shared by the API and web.    |
| [`packages/billing`](packages/billing)                   | The Stripe client, webhook checks and event handling.                   |
| [`packages/email`](packages/email)                       | Transactional email templates and the list of emails people can choose. |
| [`packages/github-webhooks`](packages/github-webhooks)   | Webhook signature checks and the compact queue message format.          |
| [`packages/lint-runner`](packages/lint-runner)           | The lint container image and its protocol with the API.                 |
| [`packages/machine-protocol`](packages/machine-protocol) | Messages between a connected machine and the gateway.                   |
| [`packages/runner-order`](packages/runner-order)         | The runner order schema, defaults and labels.                           |

Each app and package has its own README. Longer write-ups live in [`docs/`](docs): [Cloudflare Access](docs/cloudflare-access.md), the [GitHub App](docs/github-app.md) and the [pick runner](docs/architecture/pick-runner.md).

## Development

Use the Node.js version in `.nvmrc` (24.x) and pnpm 11 (pinned by `packageManager`, so Corepack picks it up). Then, from the repository root:

```sh
pnpm install
pnpm check
```

`pnpm check` runs everything CI runs:

- `pnpm lint` runs Oxlint.
- `pnpm format` formats with oxfmt; `pnpm format:check` verifies it.
- `pnpm typecheck` checks types without emitting JavaScript.
- `pnpm test` runs the Vitest suite once; `pnpm test:watch` reruns affected tests as files change.

Write code in TypeScript and put tests next to the code they cover, as `*.test.ts` or `*.test.mts`. `pnpm install` sets up a Husky pre-commit hook that runs Oxlint and oxfmt on staged files and then type checks. In VS Code or Cursor, install the recommended Oxc extension to format on save.

The CLI (`apps/cli`) needs Rust (rustup); `cargo test` there runs its tests, and `pnpm relayrunner` runs it.

To run the stack locally, start the API and the dashboard (see [`apps/api`](apps/api#run-it-locally) and [`apps/web`](apps/web#develop)).

### Spec checks

`pnpm test:specs` model-checks the Router specs in `docs/specs/` and runs the property tests that compare generated inputs with the real pick, holds and waiting line. CI runs the same files with `pnpm test`. A failure prints a model counterexample or a shrunk property-test input. See [docs/specs/README.md](docs/specs/README.md).

### Routing tests

Run `pnpm test:routing` for the full local routing suite. It uses in-memory D1 and simulated provider and GitHub responses. The usual `pnpm test` runs eight of the 288 capacity cases. The full set varies the provider's job and vCPU limits, the step's limit, and the age of the last reading. Each case checks either four competing jobs or four legs of one matrix. To repeat a case, pass part of its name with `pnpm test:routing -t 'reading age 120000'`.

### Environment files

Each place that reads local settings has an example to copy. The copies are gitignored.

| Example                                                    | Copy to     | For                                                                         |
| ---------------------------------------------------------- | ----------- | --------------------------------------------------------------------------- |
| [`.env.example`](.env.example)                             | `.env`      | Cloudflare API credentials and the Access service token for admin commands. |
| [`apps/api/.dev.vars.example`](apps/api/.dev.vars.example) | `.dev.vars` | The API's local secrets: Better Auth and the GitHub App's OAuth client.     |
| [`apps/web/.env.example`](apps/web/.env.example)           | `.env`      | Where the dashboard's dev server proxies `/api`.                            |

The webhooks Worker has none: its secrets live in the Secrets Store (see [`apps/webhooks`](apps/webhooks#run-it-locally)). The CLI reads `RELAYRUNNER_URL` and `RELAYRUNNER_HOME` from the shell (see [`apps/cli`](apps/cli)).

## Commits and pull requests

Commit messages and pull request titles use [Conventional Commits](https://www.conventionalcommits.org/), such as `feat(api): add runner order rules`. [AGENTS.md](AGENTS.md) has the full conventions, which apply to people and coding agents alike.
