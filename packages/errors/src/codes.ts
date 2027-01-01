/** What every code in {@link ERRORS} says about itself. */
export interface ErrorSpec {
  /** The HTTP status the API answers with. */
  status: number;
  /** The default message: a plain sentence a person or an agent can act on. */
  message: string;
}

/**
 * Every error code the API can return. A code never changes once it ships; its message can.
 * Feature-specific codes read `DOMAIN_FAILURE`, so the code alone names the feature and what
 * went wrong. Add a code here before returning it: apps/site builds the errors page and the
 * OpenAPI enum from this list.
 */
export const ERRORS = {
  // Requests
  INVALID_REQUEST: { status: 400, message: "The request isn't valid." },
  PAYLOAD_TOO_LARGE: { status: 413, message: "The request body is too large." },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: "Send the request body as application/json." },
  NOT_FOUND: { status: 404, message: "Not found." },
  METHOD_NOT_ALLOWED: { status: 405, message: "That method isn't allowed here." },
  RATE_LIMITED: { status: 429, message: "Too many requests. Try again shortly." },
  RUNNER_POOL_STATUS_CONFLICT: {
    status: 409,
    message: "The pool already has a different report at this time or a newer report.",
  },
  RUNNER_POOLS_UNAVAILABLE: {
    status: 503,
    message: "Runner pools are temporarily unavailable. Try again later.",
  },
  INTERNAL_ERROR: { status: 500, message: "Something went wrong on our side." },

  // Sign-in and access
  UNAUTHENTICATED: { status: 401, message: "Sign in first." },
  INVALID_TOKEN: { status: 401, message: "The token is invalid, expired or revoked." },
  FORBIDDEN: { status: 403, message: "You don't have access to that." },
  // The web app's own: Cloudflare Access sent an operator route's request to its sign-in page.
  ACCESS_REQUIRED: {
    status: 403,
    message: "Your Cloudflare Access sign-in ended. Sign in again to open operator pages.",
  },
  AGENT_NOT_ALLOWED: { status: 403, message: "Agent tokens can't call this route." },
  AGENT_CHANGES_OFF: {
    status: 403,
    message:
      "This agent can't make changes in this workspace. Its person can turn on Allow changes for it in Settings → Agents.",
  },
  NOT_A_MEMBER: { status: 403, message: "You aren't a member of that workspace." },
  LEGAL_TERMS_OUTDATED: {
    status: 409,
    message: "The terms changed since you opened this page. Reload it to read the new version.",
  },

  // Workspaces and users
  NO_ACTIVE_WORKSPACE: { status: 409, message: "Pick a workspace first." },
  WORKSPACE_REQUIRED: {
    status: 409,
    message:
      "This token reads more than one workspace. Name one with the x-relayrunner-workspace header.",
  },
  OPS_CONFIRM_INVALID: {
    status: 409,
    message:
      "The confirmation token is invalid or expired. Call again without it for a fresh preview.",
  },
  EVENT_WEBHOOK_UNREACHABLE: {
    status: 422,
    message:
      "The webhook URL didn't answer the verification challenge. It must be public HTTPS and echo the challenge in a 2xx response.",
  },
  EVENT_SUBSCRIPTION_LIMIT: {
    status: 409,
    message: "You have as many event subscriptions as allowed. Unsubscribe one first.",
  },
  CANNOT_DEMOTE_SELF: { status: 400, message: "You can't remove your own operator role." },
  CANNOT_DELETE_SELF: { status: 400, message: "You can't delete your own account here." },
  ACCOUNT_LAST_MEMBER: {
    status: 409,
    message:
      "You're the last member of a workspace you can't delete. Ask an owner of the GitHub organization to uninstall the App, or have someone else sign in to it first.",
  },
  ACCOUNT_PLAN_RENEWS: {
    status: 409,
    message:
      "A workspace that only you are in has a paid plan that still renews. Cancel it with Manage billing on its Plan page, then delete your account.",
  },
  ACCOUNT_HAS_CREDITS: {
    status: 409,
    message:
      "A workspace that goes with your account, or that only you are in, has credits left. Email feedback@relayrunner.dev and we'll refund them, then delete your account.",
  },
  WORKSPACE_PLAN_RENEWS: {
    status: 409,
    message:
      "This workspace has a paid plan that still renews. Cancel it with Manage billing on the Plan page, then delete the workspace.",
  },
  WORKSPACE_HAS_CREDITS: {
    status: 409,
    message:
      "This workspace has credits left. Email feedback@relayrunner.dev and we'll refund them, then delete the workspace.",
  },
  USER_HAS_SHARED_WORKSPACES: {
    status: 409,
    message: "The user is in workspaces with other members. Remove them from those first.",
  },

  // Machines and the CLI
  MACHINE_NOT_OWNED: { status: 403, message: "Only a machine with an owner can do this." },
  // A code that expired reads the same: the client's next poll after it expires deletes it.
  DEVICE_CODE_INVALID: {
    status: 400,
    message:
      "That code has expired or doesn't match a sign-in request. Use the newest code in your terminal, or start the sign-in again.",
  },
  DEVICE_CODE_EXPIRED: {
    status: 400,
    message: "That code has expired. Run `relayrunner connect` again for a new one.",
  },
  DEVICE_CODE_USED: { status: 409, message: "That code has already been used." },
  DEVICE_CODE_CLAIMED: {
    status: 403,
    message:
      "Another account already approved or denied this request. Run `relayrunner connect` again for a new code.",
  },
  WEBSOCKET_REQUIRED: { status: 426, message: "Connect with a WebSocket upgrade." },

  // Routing
  RUNNER_ORDER_INVALID: { status: 400, message: "The runner order isn't valid." },
  RUNNER_ORDER_CHANGED: {
    status: 409,
    message: "The runner order changed since you read it. Read it again, then make your change.",
  },

  // Providers and prices
  PROVIDER_UNKNOWN: { status: 400, message: "There's no provider with that id." },
  EVALUATION_ACTIVE: {
    status: 409,
    message: "This workflow is already being evaluated. Wait for it to finish or stop it first.",
  },
  WORKFLOW_NOT_DISPATCHABLE: {
    status: 409,
    message:
      "The workflow can't be started on demand. Add `workflow_dispatch` to its `on:` triggers on the default branch, then try again.",
  },
  EVALUATION_NOT_STARTED: {
    status: 502,
    message: "GitHub didn't start the workflow. Try again in a minute.",
  },
  PROVIDER_INVALID: {
    status: 400,
    message: "Fill in a name, summary and labels, and use https:// links.",
  },
  PROVIDER_ID_INVALID: {
    status: 400,
    message: "Use lowercase letters, numbers and dashes for the id.",
  },
  PROVIDER_PREFIXES_INVALID: {
    status: 400,
    message: "Add at least one label prefix, three or more characters each.",
  },
  PROVIDER_EXISTS: { status: 409, message: "There's already a provider with that id." },
  PROVIDER_PREFIX_TAKEN: {
    status: 409,
    message: "Another provider, or GitHub's own runners, already use labels like that.",
  },
  PROVIDER_NOT_LINKED: {
    status: 404,
    message:
      "This workspace doesn't manage a provider listing. Email feedback@relayrunner.dev to link one.",
  },
  PROVIDER_WORKSPACE_TAKEN: {
    status: 409,
    message: "That workspace already manages another provider.",
  },
  WORKSPACE_UNKNOWN: { status: 404, message: "There's no workspace with that slug." },
  PROVIDER_NOT_CONNECTED: { status: 404, message: "That provider isn't connected." },
  PROVIDER_LAST_STEP: {
    status: 409,
    message:
      "That provider is the only step turned on in a runner order. Add or turn on another step there first.",
  },
  PROVIDER_SIGN_IN_UNAVAILABLE: {
    status: 404,
    message:
      "Signing in to that provider isn't set up here. Paste an API key in Settings › Providers instead.",
  },
  PROVIDER_ORGANIZATION_MISMATCH: {
    status: 400,
    message:
      "That token is for another GitHub organization. Make one for the organization this workspace is installed on.",
  },
  PROVIDER_WORKSPACE_UNCLEAR: {
    status: 409,
    message: "Name the workspace to connect it to.",
  },
  EVALUATION_WORKSPACE_UNCLEAR: {
    status: 409,
    message: "Name the workspace with --workspace.",
  },
  PROVIDER_TOKEN_REJECTED: {
    status: 400,
    message: "The provider didn't accept that token. Check it and its scope.",
  },
  PROVIDER_UNREACHABLE: {
    status: 502,
    message: "The provider's API didn't answer. Try again shortly.",
  },
  PRICE_NOT_HELD: {
    status: 400,
    message:
      "Only a held price file read can be approved. To change this price, change our copy of the provider's prices in a pull request.",
  },
  TOKEN_STORAGE_UNAVAILABLE: {
    status: 503,
    message: "Saving provider tokens isn't set up on this server yet.",
  },

  // Telemetry
  TELEMETRY_ENDPOINT_INVALID: {
    status: 400,
    message: "Use an https URL on the internet, like https://api.honeycomb.io.",
  },
  TELEMETRY_HEADER_MISSING: { status: 400, message: "Enter a value for each header." },
  TELEMETRY_NOT_CONFIGURED: { status: 404, message: "Telemetry isn't set up for this workspace." },
  CHAT_CHANNEL_INVALID: {
    status: 400,
    message: "Check the bot token and chat, or the webhook URL.",
  },
  CHAT_CHANNEL_REFUSED: { status: 400, message: "The chat didn't take a test message." },
  CHAT_CHANNEL_LIMIT: {
    status: 409,
    message: "This workspace posts to as many chats as it can. Remove one first.",
  },
  CHAT_CHANNEL_NOT_FOUND: { status: 404, message: "That chat isn't set up any more." },
  BUCKET_INVALID: {
    status: 400,
    message: "Check the bucket settings: an https endpoint, the bucket's name and its region.",
  },
  BUCKET_SECRET_MISSING: { status: 400, message: "Enter the secret access key." },
  BUCKET_NOT_CONFIGURED: { status: 404, message: "No bucket is set up for this workspace." },

  // GitHub webhooks
  WEBHOOK_SIGNATURE_INVALID: {
    status: 401,
    message: "The webhook signature is missing or doesn't match the App's secret.",
  },
  WEBHOOK_SECRET_NOT_CONFIGURED: {
    status: 500,
    message: "The webhook secret for this App isn't set up on this server.",
  },
  WEBHOOK_ENQUEUE_FAILED: {
    status: 503,
    message: "The delivery couldn't be queued. Redeliver it from the App's settings.",
  },

  // GitHub
  GITHUB_ACCESS_UNVERIFIED: {
    status: 401,
    message: "Sign in again so GitHub can confirm which workspaces you can see.",
  },
  GITHUB_UNAVAILABLE: {
    status: 502,
    message: "GitHub didn't answer. Try again shortly.",
  },
  GITHUB_RATE_LIMITED: {
    status: 503,
    message: "GitHub's API limit was reached. Try again shortly.",
  },
  GITHUB_APP_NOT_CONFIGURED: { status: 500, message: "The GitHub App isn't set up." },

  // Feature flags, read and changed by the operator MCP server (apps/api/src/operator/flag-admin.ts)
  FLAGS_NOT_CONFIGURED: {
    status: 503,
    message:
      "Flag changes aren't set up: the API has no FLAGSHIP_API_TOKEN (docs/feature-flags.md).",
  },
  FLAGSHIP_UNAVAILABLE: { status: 502, message: "Cloudflare Flagship didn't answer." },

  // Email (apps/api/src/email.ts)
  EMAIL_NOT_SENT: {
    status: 502,
    message: "The email didn't go out. Nothing was recorded, so you can try again.",
  },

  // Stripe
  STRIPE_NOT_CONFIGURED: { status: 503, message: "Payments aren't set up yet." },
  STRIPE_PRICE_MISSING: {
    status: 503,
    message: "This plan has no price yet. Try again later.",
  },
  ALREADY_SUBSCRIBED: {
    status: 409,
    message: "This workspace already has a subscription. Choose Manage billing to change it.",
  },
  BALANCE_TOP_UP_AMOUNT: {
    status: 400,
    message: "Add between $1 and $500 at a time, in whole dollars.",
  },
  BALANCE_PAYMENT_UNCONFIRMED: {
    status: 409,
    message: "Stripe hasn't confirmed this payment yet. Your balance updates once it does.",
  },
  AUTO_TOP_UP_SETTINGS: {
    status: 400,
    message:
      "Set a threshold from $0 to $1,000 and a top-up amount from $1 to $500, in whole dollars.",
  },
  AUTO_TOP_UP_NO_CARD: {
    status: 409,
    message: "Save a card before you turn on auto top-up.",
  },
  AUTO_TOP_UP_CARD_UNCONFIRMED: {
    status: 409,
    message: "Stripe hasn't confirmed this card yet. Try again in a moment.",
  },
  STRIPE_SIGNATURE_INVALID: {
    status: 400,
    message: "The Stripe-Signature header doesn't match this endpoint's signing secret.",
  },
} as const satisfies Record<string, ErrorSpec>;

export type ErrorCode = keyof typeof ERRORS;

export function isErrorCode(code: unknown): code is ErrorCode {
  return typeof code === "string" && Object.hasOwn(ERRORS, code);
}
