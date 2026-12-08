#!/usr/bin/env bash
# One-time setup of staging's Cloudflare resources and generated secrets (docs/staging.md).
# Run from the repo root with the repo's .env loaded (cf reads CLOUDFLARE_ACCOUNT_ID from it) and a
# Cloudflare login that can create them, for both cf and Wrangler:
#   set -a; source .env; set +a; bash apps/api/scripts/staging-setup.sh
# It's safe to run again: anything that already exists is reported and skipped.
set -uo pipefail
cd "$(dirname "$0")/.."

STORE=eac3493b9fef4234a832f5f3fdcc8a41
FAILED=0

if ! command -v cf >/dev/null; then
  echo "The cf CLI isn't installed (https://developers.cloudflare.com/cf/). Install it and run this again." >&2
  exit 1
fi

# Runs a step and reports a failure, without stopping the rest. A step that fails because the
# resource already exists is fine; anything else needs a look.
run() {
  echo "+ $*"
  if ! "$@"; then
    echo "  ✘ That step failed (fine only if it says the resource already exists)." >&2
    FAILED=1
  fi
}

# D1. Put the id it prints into env.staging.d1_databases in apps/api/wrangler.jsonc.
run pnpm exec wrangler d1 create relayrunner-staging

for queue in github-webhooks github-webhooks-dlq installation-tasks telemetry job-logs operator-pings; do
  run cf queues create --queue-name "relayrunner-staging-$queue"
done

run cf r2 buckets create --name relayrunner-staging-webhook-dead-letters
run cf r2 buckets lifecycle update relayrunner-staging-webhook-dead-letters --rules '[{"id":"expire-30d","enabled":true,"conditions":{"prefix":""},"deleteObjectsTransition":{"condition":{"type":"Age","maxAge":2592000}}}]'

# Secrets nobody has to know: generated here and never shown.
run cf secrets-store secrets create "$STORE" \
  --body "$(jq -n --arg v "$(openssl rand -base64 32)" '[{name: "STAGING_PROVIDER_TOKEN_KEY", value: $v, scopes: ["workers"]}]')"
openssl rand -base64 32 | run pnpm exec wrangler secret put BETTER_AUTH_SECRET --env staging

if [ "$FAILED" = 1 ]; then
  echo
  echo "Some steps failed; see the ✘ lines above."
fi

cat <<'EOF'

Next. Still to do by hand (docs/staging.md, "One-time setup"):
  - Create the RelayRunner Staging GitHub App, then store its key, webhook secret and client secret.
  - Put the D1 id above, the App's ID and client ID, and the Access AUDs into the wrangler.jsonc files.
EOF
