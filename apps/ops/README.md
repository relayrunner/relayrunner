# RelayRunner ops

The operator MCP server at `https://agents.relayrunner.dev/ops` (the old `agents.relayrunner.app` host works too). RelayRunner operators connect an agent to it to check production: health, workspaces, users, routing and single-job traces.

```
agent ──▶ relayrunner-ops ──▶ relayrunner-api /api/ops (service binding)
          /ops zone routes     checks the token and the operator role
   │
   └─ OAuth sign-in ──▶ app.relayrunner.dev (Better Auth in relayrunner-api)
```

## Hosting

The Worker has no custom domain. On each of the public MCP server's hosts (`agents.relayrunner.dev`, and the old `agents.relayrunner.app`), it owns two zone routes: `/ops*` and `/.well-known/oauth-protected-resource/ops*`. Cloudflare runs a route ahead of a custom domain on the same hostname, so these paths reach `relayrunner-ops` and everything else still reaches `relayrunner-agents`, which never holds operator code. The routes also match paths like `/opsfoo`; the Worker answers 404 for those.

## Signing in

Operators sign in the same way as for the public server: add the URL, and the client finds the dashboard's auth server at `/.well-known/oauth-protected-resource/ops`. The token is for this server's own resource (`OPS_MCP_URL` in `apps/api/wrangler.jsonc`):

1. Only an operator (`user.role = 'operator'`) gets a token for it (`agentGrantClaim` in `apps/api/src/auth/agent-auth.ts`). The sign-in still asks which workspaces to share, but an ops token reads across all of them.
2. Each call forwards the token to the API's `/api/ops` routes, which verify it for that resource and read the role from D1 again (`apps/api/src/middleware/ops.ts`). Revoking operator on `/admin/users` cuts off the next call.
3. Tokens for the public server don't open `/api/ops`, and ops tokens don't open any other route.

Each operator gets 60 calls a minute.

## Tools

| Tool             | What it reads                                                                        |
| ---------------- | ------------------------------------------------------------------------------------ |
| `ops_status`     | Open health issues, dead letters in the last 24 hours, routing in the last 24 hours  |
| `find_workspace` | Workspaces by id, slug, name or GitHub login, with members, machines and recent jobs |
| `find_user`      | Users by id, email or name, with role and workspaces                                 |
| `install_health` | Broken workspace integrations: suspended Apps, rejected tokens, paused exports       |
| `routing_health` | Routing across workspaces over 24 hours or 7 days (Admin › Routing)                  |
| `job_trace`      | One routed run by job or run id: jobs, route decisions, machines and retries         |
| `digest`         | The operator digest for any day or week, without posting it to Slack                 |
| `dead_letters`   | Webhooks that failed every retry, kept 14 days                                       |
| `list_feedback`  | Feedback from the dashboard, agents and Mac crash reports, with our review status    |
| `audit_log`      | The changes operators applied with the tools below                                   |

### Changes

Each change takes two calls. The first only previews: it says what would change and returns a confirmation token. The second, with the same arguments and that token, applies it. The token is an HMAC of the operator, the tool and its exact arguments, and lasts 5 to 10 minutes, so an agent can only apply what the person saw. Every applied change goes in the `ops_audit` table (`apps/api/src/operator/ops-actions.ts`).

| Tool                  | What it changes                                                                       |
| --------------------- | ------------------------------------------------------------------------------------- |
| `replay_dead_letter`  | Sends a webhook dead letter back through the webhook queue                            |
| `discard_dead_letter` | Deletes a webhook dead letter                                                         |
| `rerun_install_task`  | Queues an installation's signals refresh or a provider connection's usage sync        |
| `set_operator`        | Grants or revokes a user's operator role (never your own)                             |
| `pause_routing`       | Pauses a workspace's routing: its jobs run on their GitHub-hosted label until resumed |
| `check_price_file`    | Runs the price check for one provider now                                             |
| `set_feedback_status` | Marks feedback open, addressed or won't fix, for our records (the sender isn't told)  |
| `reseal_secrets`      | Seals stored secrets again with the newest key, after a key rotation                  |

All are D1 or R2 reads in `apps/api/src/operator/ops-lookups.ts` and the modules it names, sharing code with the Admin pages and the digest. None calls GitHub or the Router.

## Setup

Add a Workers Builds trigger for `relayrunner-ops`, like the other Workers. Deploy the API first, so the auth server knows the ops resource.
