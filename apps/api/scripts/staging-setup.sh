#!/usr/bin/env bash
# One-time setup of staging's Cloudflare resources and generated secrets (docs/staging.md).
# Uses Wrangler only, so a `wrangler login` that can create them is all it needs. Run it from the
# repo root:
#   bash apps/api/scripts/staging-setup.sh
# It's safe to run again: a step that fails because the resource already exists is fine.
set -uo pipefail
cd "$(dirname "$0")/.."

STORE=eac3493b9fef4234a832f5f3fdcc8a41
FAILED=0

wrangler() { pnpm exec wrangler "$@"; }

# Runs a step and reports a failure, without stopping the rest.
run() {
  echo "+ $*"
  if ! "$@"; then
    echo "  ✘ That step failed (fine only if it says the resource already exists)." >&2
    FAILED=1
  fi
}

# The D1 database (relayrunner-staging) already exists; its id is in apps/api/wrangler.jsonc.

for queue in github-webhooks github-webhooks-dlq installation-tasks telemetry job-logs operator-pings history-copy; do
  run wrangler queues create "relayrunner-staging-$queue"
done

run wrangler r2 bucket create relayrunner-staging-webhook-dead-letters --update-config=false
run wrangler r2 bucket lifecycle add relayrunner-staging-webhook-dead-letters expire-30d --expire-days 30 --force
run wrangler r2 bucket create relayrunner-staging-dashboard-files --update-config=false
run wrangler r2 bucket lifecycle add relayrunner-staging-dashboard-files expire-30d --expire-days 30 --force

# Secrets nobody has to know: generated here and never printed.
run wrangler secrets-store secret create "$STORE" --remote --scopes workers \
  --name STAGING_PROVIDER_TOKEN_KEY --value "$(openssl rand -base64 32)"
openssl rand -base64 32 | run wrangler secret put BETTER_AUTH_SECRET --env staging

if [ "$FAILED" = 1 ]; then
  echo
  echo "Some steps failed; see the ✘ lines above."
fi

cat <<'EOF'

Next. Still to do by hand (docs/staging.md, "One-time setup"):
  - Create the RelayRunner Staging GitHub App, then store its key, webhook secret and client secret.
  - Put the App's ID and client ID, and the Access AUDs, into the wrangler.jsonc files.
EOF
