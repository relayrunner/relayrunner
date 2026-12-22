# Repository instructions

## Product context

Read [PRODUCT.md](PRODUCT.md) before starting work in this repository. Use it to guide product and implementation decisions.

## Writing copy

These rules apply to anything people read: the site, the docs, dashboard labels, CLI output, emails, and MCP tool descriptions.

- Avoid mannered prose. That means no clipped two-fragment headlines ("Fallbacks first. No surprises."), no "X, not Y" or "No A, no B" cadences, no cute turns of phrase, and no repeated catchphrases. A headline says what the reader can do, and the body explains how it works in full sentences.
- Use active voice with a real subject, such as "you", "the job", "the dashboard", or "GitHub". Don't make the product name the subject of a body sentence ("RelayRunner runs…").
- Be clear before you are complete. Leave out caveats, edge cases, and internal detail that don't change what the reader does.

## Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/) for every commit message and every pull request title. This applies to each commit you make, not only the squash-merge title, and to cloud agents as much as local ones.

- Write each on a single line in the form `type(scope): description`, such as `feat(api): log workflow jobs that ask for the relayrunner label`.
- The scope is optional. When you use one, name the app or package, such as `api`, `web`, `webhooks`, `cli`, or `site`.
- Write the description in the imperative mood and in lowercase, with no trailing period.
- Mark a breaking change with `!`, such as `feat(api)!: …`.

Never commit screenshots or other PR images to the repository. Upload them with the Uploads MCP or CLI and attach them to the pull request as a comment. The exceptions are the dashboard screenshots the README and the site show, in `.github/readme/` and `apps/site/public/screenshots/`. `pnpm screenshots` captures them from the dashboard's sample data, so refresh them with it rather than by hand.

## Formatting and checks

Format with oxfmt (`pnpm format`) and lint with Oxlint (`pnpm lint`). `pnpm lint` also fails on import cycles: move what both modules need into a module of its own. `pnpm knip` fails on exports and files nothing imports: delete them, or tag an export that is a deliberate API with `@public`. Run `pnpm check` before you push; CI runs the same checks, with the tests beside the others. The pre-commit hook formats and lints staged files, so don't skip it with `--no-verify`.

Test files share one module graph per Vitest worker (`vitest.config.ts`), so a test that changes module-level state, such as a cache or a stubbed global, must undo it. A file that calls `vi.mock` runs on its own graph instead.

## API errors

The API answers every failure with a code from `@relayrunner/errors`: `throw new AppError("CODE")` in a route, and add new codes to `packages/errors/src/codes.ts` rather than returning a string. See [packages/errors/README.md](packages/errors/README.md).

## Feature flags

Use a Cloudflare Flagship flag when unreleased work changes what existing users see or how their CI behaves, or carries real risk, so it can merge and deploy before anyone sees it. Low-risk additions that change nothing until someone opts in, such as a new setting, don't need one. Guard both the API and the dashboard, following [docs/feature-flags.md](docs/feature-flags.md). Don't create or change flags in Flagship unless a maintainer asks.

## Staging

To try a branch end to end before it merges (webhooks, Durable Objects, containers, migrations), add the `deploy:staging` label to its PR. The Staging workflow deploys it to https://staging.relayrunner.dev and comments when it's live; push to `relayrunner/relayrunner-staging-ci-tests` to run jobs through it. Add `staging:reset` to start from a fresh database. When you add a D1 table, list it in `apps/api/src/db/table-kinds.ts`; when you add a binding to a `wrangler.jsonc`, add it to that file's `env.staging` too, or note why staging leaves it out. See [docs/staging.md](docs/staging.md).

## Self-hosting

`pnpm self-host` builds a self-hosted deploy's Wrangler configs from the api, webhooks and web `wrangler.jsonc` files ([docs/self-hosting.md](docs/self-hosting.md)). When you add a top-level key, var, secret or container to one of them, add a rule for it in `apps/api/scripts/self-host-config.ts`: keep it, replace it with the deploy's own value, or drop it. Its test fails until you do, so production's values never reach a self-hosted deploy by default.

## Releasing the CLI

A PR that changes what the `relayrunner` CLI (`apps/cli`), the Mac app (`apps/mac`) or the Provider API check (`providers/provider-check`) does for people who install it adds a changeset (`pnpm changeset`). Don't bump a `package.json` version by hand. Run `pnpm release:mac` only on a maintainer's explicit go, because it publishes the Mac app. See [.changeset/README.md](.changeset/README.md).

## Cloudflare CLI

Use the [cf CLI](https://developers.cloudflare.com/cf/) for Cloudflare account and resource work, such as D1, R2, queues, secrets, DNS and Access. Load the repo's `.env` first, find a command with `cf cli search "<task>"`, and check it with `--dry-run` before running it.

Use Wrangler for what reads `wrangler.jsonc`: `wrangler dev`, deploys, previews, container builds, D1 migrations (`pnpm db:migrate:*`) and the local Secrets Store. Never run `cf dev`, `cf build` or `cf deploy` here: they ignore `wrangler.jsonc` and can rewrite `package.json`.

## Agent skills

Load the `security-audit` skill for a security audit, a vulnerability review, or a pen test. Its files are vendored, so don't edit them by hand; update them with `npx skills update`.

The `verify` skill (`.agents/skills/verify`) says how to run the dashboard, site, API and CLI to check a change by hand. Follow it before you call a change done. `REVIEW.md` tells code reviewers what counts as a serious bug here.

The skills in `skills/` are for people who use RelayRunner, not for working on this repo. When you change a CLI command or flag, the relay version, or the MCP tools, update the matching skill in the same PR, then run `pnpm plugin-skills:sync` to copy it into the plugin ([docs/agent-plugin.md](docs/agent-plugin.md)).

## Preview URLs and admin views

Dashboard preview URLs and the operator `/admin/*` views sit behind Cloudflare Access. To reach them, send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers from `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. `GET /admin/access` confirms the token works. See [docs/cloudflare-access.md](docs/cloudflare-access.md).
