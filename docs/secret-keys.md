# Secret keys and rotation

The API stores the secrets workspaces give it encrypted in D1, so a copy of the database can't use them.

| What                               | Where                                                      | Encrypted with                     |
| ---------------------------------- | ---------------------------------------------------------- | ---------------------------------- |
| Provider tokens and sign-in grants | `provider_connection.token`                                | `PROVIDER_TOKEN_KEY` ring          |
| Telemetry headers                  | `telemetry_export.headers`, `telemetry_export.log_headers` | `PROVIDER_TOKEN_KEY` ring          |
| Log bucket credentials             | `log_bucket.credentials`                                   | `PROVIDER_TOKEN_KEY` ring          |
| Chat bot tokens and webhooks       | `chat_channel.target`                                      | `PROVIDER_TOKEN_KEY` ring          |
| Modal token secret                 | `modal_connection.token_secret`                            | `PROVIDER_TOKEN_KEY` ring          |
| GitHub sign-in tokens              | `account.access_token`, `account.refresh_token`            | `BETTER_AUTH_SECRET` (Better Auth) |

The `PROVIDER_TOKEN_KEY` ring is AES-256-GCM (`apps/api/src/providers/connections/provider-tokens.ts`). Each value starts with the version of the key that sealed it (`v1.…`) and is bound to its workspace and purpose, so it can't be opened from another row. The keys live in the Cloudflare Secrets Store, never in D1. The dashboard and API never send a stored secret back: the dashboard shows the last four characters. A telemetry header someone saves as not secret also keeps a readable copy of its value in `header_hints` or `log_header_hints`.

A new column that holds a sealed value must be added to `SEALED_COLUMNS` in `apps/api/src/operator/reseal-secrets.ts`, or rotation leaves it on the old key.

## Rotating `PROVIDER_TOKEN_KEY`

Rotate when a key may have leaked, or on a schedule. Version 1 is `PROVIDER_TOKEN_KEY`, version 2 is `PROVIDER_TOKEN_KEY_V2`. For a version 3, add its binding name to `KEY_BINDINGS` in `provider-tokens.ts` first.

1. Create the new key in the Secrets Store (32 random bytes, base64):

   ```sh
   cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 \
     --body "$(jq -n --arg v "$(openssl rand -base64 32)" '[{name: "PROVIDER_TOKEN_KEY_V2", value: $v, scopes: ["workers"]}]')"
   ```

2. Bind it in `apps/api/wrangler.jsonc` as `PROVIDER_TOKEN_KEY_V2`, next to the existing key, and merge. From that deploy on, new values are sealed with version 2 and old ones still open with version 1.
3. Run the operator `reseal_secrets` action (operator MCP server) until its preview says every stored secret is on the current keys. Each run moves up to 200 values of each kind.
4. Remove the old key's binding and merge. Delete the old secret from the Secrets Store once that deploy is live. Rows deleted before the rotation still sit in D1 Time Travel for 30 days, sealed with the old key, so deleting the old key is what makes them unreadable.

Staging has its own keys (`STAGING_PROVIDER_TOKEN_KEY`); rotate them the same way under `env.staging`.

## GitHub sign-in tokens

Better Auth encrypts these with `BETTER_AUTH_SECRET` (`account.encryptOAuthTokens`). Tokens saved before that was turned on are still plain text until the next renewal; `reseal_secrets` encrypts the rest. Rotating `BETTER_AUTH_SECRET` also signs everyone out, so it's a separate decision.
