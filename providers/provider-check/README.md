# @relayrunner/provider-check

Checks a [RelayRunner Provider API v1](https://relayrunner.dev/docs/providers/provider-api) implementation against the contract and prints a pass or fail line per rule.

```sh
PROVIDER_API_KEY=sk_test_… npx @relayrunner/provider-check --base https://api.example.dev/v1
```

Use a test key on your own account. The run starts one runner with a JIT config that can't register and cancels it within seconds; `--no-start` skips it. Add `--repo owner/name` to run one real job on a repo you admin (commit the workflow `provider-check init` prints first).

| Flag                  |                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--base <url>`        | Your base URL, such as `https://api.example.dev/v1`. Paths go right under it.                                                                |
| `--prices <url>`      | Your price file. Default: `<origin>/.well-known/runner-prices.json`.                                                                         |
| `--row <key>`         | The price row whose shape the check asks for, by its key, such as `linux-x64-4cpu-16gib`. Default: the cheapest routed standard machine row. |
| `--repo <owner/name>` | Run one real job there through your API (needs `gh` with admin on the repo).                                                                 |
| `--no-start`          | Only the rules that start nothing.                                                                                                           |
| `--usage-wait <s>`    | How long to wait for final usage.                                                                                                            |
| `--json`              | Print the report as JSON. Exit code is 1 when any rule fails.                                                                                |

## Rules

| Id               | Rule                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| PF1–PF4          | Price file: public, version 2, `api` block, well-formed rows, at least one routable row.                                                      |
| AU1–AU2          | No key or a wrong key → `401 unauthenticated`.                                                                                                |
| GT1              | Unknown lease → `404 not_found`.                                                                                                              |
| VA1–VA4          | Bad lease id, unknown field → `400 invalid_request`; a shape no row fits → `422 unsupported`.                                                 |
| CN1–CN5          | Cancel before start leaves a tombstone: `cancelled`, final empty usage, a later start → `409 lease_cancelled`; unknown reason → `not_needed`. |
| ST1–ST5          | Start → `202` in 10 s, a repeat → the same `202`, another body → `409 key_reused`, status, cancel.                                            |
| US1–US5          | Usage shape, never decreasing, final in time, final never changes, within the usage ceiling.                                                  |
| JB0–JB2, JU1–JU5 | Real job (with `--repo`): runner online in 3 min, job completes, usage checked as above.                                                      |
| ER1              | Every error body is `{"error":{code,message,outcome}}` with the code's status.                                                                |
| SE1              | No answer sends a JIT config back.                                                                                                            |

Develop: `pnpm vitest run providers/provider-check` runs the rules against an in-memory provider that follows the contract and against broken variants of it.

Release: add a changeset naming `@relayrunner/provider-check` (`pnpm changeset`). The "version packages" PR bumps it, and `publish-npm.yml` publishes the new version once that PR merges.
