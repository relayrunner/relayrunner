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

## API changes

The dashboard and the API deploy apart, and an open tab keeps its old code until its next page change, so the API always answers some older dashboards. Keep a change to a route the dashboard calls working with the dashboard that's live before it: add a field rather than rename or remove one, and accept a request without a new one. Remove the old shape in a later PR, once the dashboard has stopped using it. The CLI and the Mac app stay old for longer, so the same goes for their routes, with more time.

## Feature flags

Ship changes on for everyone, without a flag. Each flag adds friction: someone has to create it, turn it on and retire it. Changing what people see or how their CI behaves isn't a reason by itself. Add a Cloudflare Flagship flag only for a specific reason, such as a feature that takes several PRs and would look broken until the last one, a trial with a few workspaces first, or a change you must be able to turn off faster than a deploy. Say the reason in the PR. Then guard both the API and the dashboard, following [docs/feature-flags.md](docs/feature-flags.md). Don't create or change flags in Flagship unless a maintainer asks.

The dashboard's sample data (`apps/web/src/lib/sample`) is also a public demo: use made-up names, claim nothing about a real provider beyond its list price, and give a new `GET` a sample answer. See [docs/demo.md](docs/demo.md).

## Staging

To try a branch end to end before it merges (webhooks, Durable Objects, containers, migrations), add the `deploy:staging` label to its PR. The Staging workflow deploys it to https://staging.relayrunner.dev and comments when it's live; push to `relayrunner/relayrunner-staging-ci-tests` to run jobs through it. To see its dashboard, run `node scripts/staging-browser.mjs <path>`, which signs you in without GitHub. Add `staging:reset` to start from a fresh database. When you add a D1 table, list it in `apps/api/src/db/table-kinds.ts`; when you change a column of a table that `apps/api/src/history/schema.ts` also has, change both (see [docs/history-database.md](docs/history-database.md)); when you write SQL by hand, write it so Postgres takes it too (see [docs/postgres.md](docs/postgres.md)); when you add a binding to a `wrangler.jsonc`, add it to that file's `env.staging` too, or note why staging leaves it out. See [docs/staging.md](docs/staging.md).

## Releasing the CLI

A PR that changes what the `relayrunner` CLI (`apps/cli`), the Mac app (`apps/mac`) or the Provider API check (`providers/provider-check`) does for people who install it adds a changeset (`pnpm changeset`). Don't bump a `package.json` version by hand. Run `pnpm release:mac` only on a maintainer's explicit go, because it publishes the Mac app. The same goes for `pnpm release:cli:mac`, which builds the CLI's Mac binaries on a maintainer's Mac and restarts a CLI release that's stuck waiting for one of GitHub's. See [.changeset/README.md](.changeset/README.md).

## Cloudflare CLI

Use the [cf CLI](https://developers.cloudflare.com/cf/) for Cloudflare account and resource work, such as D1, R2, queues, secrets, DNS and Access. Load the repo's `.env` first, find a command with `cf cli search "<task>"`, and check it with `--dry-run` before running it.

Use Wrangler for what reads `wrangler.jsonc`: `wrangler dev`, deploys, previews, container builds, D1 migrations (`pnpm db:migrate:*`) and the local Secrets Store. Never run `cf dev`, `cf build` or `cf deploy` here: they ignore `wrangler.jsonc` and can rewrite `package.json`.

## Agent skills

Load the `security-audit` skill for a security audit, a vulnerability review, or a pen test. Its files are vendored, so don't edit them by hand; update them with `npx skills update`.

The `verify` skill (`.agents/skills/verify`) says how to run the dashboard, site, API and CLI to check a change by hand. Follow it before you call a change done. `REVIEW.md` tells code reviewers what counts as a serious bug here.

The skills in `skills/` are for people who use RelayRunner, not for working on this repo. When you change a CLI command or flag, the relay version, or the MCP tools, update the matching skill in the same PR, then run `pnpm plugin-skills:sync` to copy it into the plugin ([docs/agent-plugin.md](docs/agent-plugin.md)).

## Code Review Rules

Follow [REVIEW.md](REVIEW.md) when reviewing a pull request. In particular, flag changes that let one workspace read another's data, let jobs from public repositories run on connected machines, or require a new table before its migration has run.

## Preview URLs and admin views

Dashboard preview URLs and the operator `/admin/*` views sit behind Cloudflare Access. To reach them, send the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers from `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. `GET /admin/access` confirms the token works. See [docs/cloudflare-access.md](docs/cloudflare-access.md).
