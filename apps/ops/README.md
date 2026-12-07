# RelayRunner ops

The operator MCP server at `https://ops.relayrunner.dev/mcp`. RelayRunner operators connect an agent to it to check production: health, workspaces, users, routing and single-job traces. It's a separate Worker from the public MCP server (`apps/agents`), so nothing operator-only ships there.

```
agent ──▶ Cloudflare Access ──▶ relayrunner-ops ──▶ relayrunner-api /api/ops (service binding)
          MCP OAuth sign-in      checks the JWT       checks the JWT again + operator role
```

## Signing in

`ops.relayrunner.dev` is a Cloudflare Access MCP server application with managed OAuth, so MCP clients sign in through Access when you add the URL. The Access policy decides who gets a token. Then, on every call:

1. This Worker verifies the `Cf-Access-Jwt-Assertion` JWT against `ACCESS_AUD` and refuses service tokens.
2. It forwards the JWT to the API's `/api/ops` routes, which verify it again against `OPS_ACCESS_AUD`, find the RelayRunner user with the JWT's email, and require `user.role = 'operator'` (`apps/api/src/middleware/ops.ts`).

Sign in to Access with the email on your RelayRunner account (your GitHub primary email). Revoking operator on `/admin/users` cuts off the next call. While `ACCESS_AUD` or `OPS_ACCESS_AUD` is empty, both answer 404.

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

All are D1 or R2 reads in `apps/api/src/operator/ops-lookups.ts`, sharing code with the Admin pages and the digest. None calls GitHub or the Router.

## Setup

1. Create the Access MCP server application for `ops.relayrunner.dev` with managed OAuth and an operators-only policy.
2. Put its AUD in `ACCESS_AUD` here and `OPS_ACCESS_AUD` in `apps/api/wrangler.jsonc`.
3. Add a Workers Builds trigger for `relayrunner-ops`, like the other Workers.
