# Self-hosting

You can run your own copy of RelayRunner on your Cloudflare account, on a host name you own, with your own GitHub App. This guide sets up the dashboard, the API and the webhooks Worker on one host, such as `ci.example.com`, and keeps your settings out of the repository so you can pull new versions and deploy again.

The [`pnpm self-host`](../apps/api/scripts/self-host.ts) command does the work. Each step reads `self-host.json` and is safe to run again.

## What you need

- A Cloudflare account with a zone for the host name you want, such as `example.com` for `ci.example.com`. The Workers Paid plan is recommended: the API uses five cron triggers, and the optional Container features need it.
- A GitHub organization or personal account to own the GitHub App.
- Node.js 24 and pnpm, as in [CONTRIBUTING.md](../CONTRIBUTING.md). Docker too, if you turn on a Container feature.
- Wrangler signed in to that account. Run `pnpm --filter @relayrunner/api exec wrangler login`, or set `CLOUDFLARE_API_TOKEN` to a token with the permissions below.

## Set it up

1. **Write your settings.** Copy [`self-host.example.json`](../self-host.example.json) to `self-host.json` at the repo root, and set `accountId` to your Cloudflare account ID and `hostname` to the host the dashboard will use. Set `github.owner` to the organization that should own the App, or remove it to use your personal account. git ignores `self-host.json`. To keep it elsewhere, such as in a private repository, pass `--settings <file>` to every step.

2. **Create the Cloudflare resources.**

   ```sh
   pnpm self-host provision
   ```

   This creates the D1 database, the queues and the dead-letter R2 bucket, finds or creates the account's Secrets Store, and stores a generated `PROVIDER_TOKEN_KEY`, which seals the provider API keys people connect. It saves the database and store IDs in `self-host.json`.

3. **Create the GitHub App.**

   ```sh
   pnpm self-host github-app
   ```

   Open the page it prints and press **Create the GitHub App**. GitHub creates the App from a manifest with the permissions and events in [github-app.md](github-app.md), then sends your browser back to the command, which stores the App's private key and webhook secret in the Secrets Store and saves its ID, slug and client ID in `self-host.json`. The client secret waits in `.self-host/pending-secrets.json` (readable only by you) until the first deploy sets it on the API Worker.

   The page runs on `localhost:3978`. If your browser runs on another machine, pass the host it reaches this one on, such as a Tailscale name, with `--host <name>`, or forward the port with `ssh -L 3978:localhost:3978 <this machine>`.

4. **Deploy.**

   ```sh
   pnpm self-host deploy
   ```

   This writes each Worker's `wrangler.self-host.jsonc`, applies the D1 migrations, and deploys the API, the webhooks Worker and the dashboard. On the first deploy it also generates `BETTER_AUTH_SECRET` and sets it and the App's client secret on the API Worker. Cloudflare adds the DNS record for your host name.

5. **Install the App.** Open `https://github.com/apps/<your app slug>/installations/new` and install it on the organization whose jobs you want to route. GitHub signs you in to your dashboard and creates a workspace for the installation.

6. **Make yourself an operator.** Operators see the dashboard's Admin section.

   ```sh
   pnpm self-host operator you@example.com
   ```

   Use the email of the GitHub account you signed in with. The Admin pages also need Cloudflare Access (below).

7. **Show the providers you use.** Newer providers, such as Groundbox and Avrea, start hidden from the Providers page, so you can't open their Connection tab. Make the ones you use Live in **Admin › Providers**.

From here, RelayRunner works the way the [docs](https://relayrunner.dev/docs) describe. Point the CLI at your host when you connect a machine:

```sh
RELAYRUNNER_URL=https://ci.example.com npx relayrunner connect
```

The relay workflow in [`relayrunner/actions`](https://github.com/relayrunner/actions) has no server URL: your App's webhooks answer it. Don't install your App and RelayRunner's hosted App on the same organization, or both will answer the same `runs-on: relayrunner` jobs.

## Update

Pull the new version and deploy again:

```sh
git pull
pnpm install
pnpm self-host deploy
```

The deploy applies any new D1 migrations first. If upstream adds a Wrangler setting that `self-host` doesn't know yet, the deploy stops and names it, rather than copying RelayRunner's own value into your deploy.

## What a self-hosted deploy leaves out

`self-host` builds each Worker's config from its `wrangler.jsonc`, keeping what any deploy needs and dropping what belongs to RelayRunner's own deploy ([`self-host-config.ts`](../apps/api/scripts/self-host-config.ts) lists every setting). These features are off:

- **Billing and email:** Stripe balances and top-ups, and Email Sending.
- **RelayRunner's own services:** the Checks and Spend Apps, Boat and Groundbox sign-in (people paste an API key instead), PostHog, the CI archive pipelines, Grafana log export and the MCP servers.
- **Feature flags:** every flag is off, since there's no Flagship app. Set `flagsAllOn` to turn them all on.
- **Workers AI** answers, unless you set `workersAi`.
- **Containers,** unless you list them in `containers`: `blacksmith` reads Blacksmith's usage for its minutes rule, `runner` runs jobs on RelayRunner's Cloudflare Containers for the orgs in `containerRunnerOrgs`, `lint` runs lint checks (it also needs a Checks App) and `modal` launches Modal sandboxes.
- **The dashboard's outside links:** the status page, the Terms of Service and the Privacy Policy. Without a Terms or Privacy link, nobody is asked to agree to it. Set them in `links` to show your own.

## Settings

| Setting               | What it does                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `accountId`           | The Cloudflare account the Workers deploy to.                                                           |
| `hostname`            | The host for the dashboard, the API (under `/api`) and GitHub's webhooks.                               |
| `github.owner`        | The organization that owns the App. Leave it out for a personal account.                                |
| `github.public`       | Whether accounts other than the owner can install the App. Off by default.                              |
| `github.appId` …      | Set by `github-app`: `appId`, `appSlug` and `clientId`.                                                 |
| `d1DatabaseId`        | Set by `provision`.                                                                                     |
| `secretsStoreId`      | Set by `provision`.                                                                                     |
| `secretPrefix`        | Goes before each Secrets Store secret's name, when other apps share the account's store.                |
| `containers`          | The Container features to deploy: `blacksmith`, `runner`, `lint`, `modal`.                              |
| `containerRunnerOrgs` | GitHub orgs whose jobs may run on RelayRunner's Cloudflare Containers.                                  |
| `workersAi`           | Turns on Workers AI answers.                                                                            |
| `flagsAllOn`          | Turns on every feature flag.                                                                            |
| `access`              | `teamDomain` and `aud` of the Cloudflare Access app in front of `/admin` (below).                       |
| `links`               | `statusPage`, `terms` and `privacy` URLs for the dashboard. Each one left out hides what depends on it. |

## Admin pages and Cloudflare Access

The dashboard's Admin pages sit behind [Cloudflare Access](cloudflare-access.md). Without it they answer 404, and everything else works. To turn them on:

1. In Cloudflare Zero Trust, add a self-hosted Access application for `<hostname>/admin` and `<hostname>/api/admin`, with a policy that lets in only your operators.
2. Copy its Application Audience (AUD) tag and your team domain (`<team>.cloudflareaccess.com`) into `access` in `self-host.json`, and deploy again.

## Permissions for an API token

If you deploy with `CLOUDFLARE_API_TOKEN` instead of Wrangler's login, give the token these account permissions: Workers Scripts Edit, Workers KV Storage Edit, D1 Edit, Queues Edit, Workers R2 Storage Edit, Secrets Store Edit, Workflows Edit, Account Settings Read, and Containers Edit if you use a Container feature. On your zone it needs Workers Routes Edit, for the dashboard's custom domain.
