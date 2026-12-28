# Feature flags

Feature flags let you merge and deploy a feature before people can see it. The flags live in the
"relayrunner" app in [Cloudflare Flagship](https://developers.cloudflare.com/flagship/), on the
RelayRunner account (app id `95c8465d-fccc-4ab0-aca0-228994c84e52`). You turn a flag on for
yourself, for a workspace, for a percentage of people or for everyone in the Cloudflare dashboard,
and the change reaches every Worker within about 30 seconds without a deploy.

Most changes don't need a flag: ship them on for everyone. Every flag is one more thing to create,
turn on and retire later, so changing what people see or how their CI behaves isn't a reason by
itself. Use one for a specific reason, and say it in the PR:

- The feature takes several PRs and would look broken until the last one.
- A few workspaces should try it before everyone else.
- You must be able to turn it off faster than a deploy.

Only the API evaluates flags, through the `FLAGS` binding in `apps/api/wrangler.jsonc`. The
dashboard reads them from `GET /api/flags`, because reading Flagship from the browser would need a
Cloudflare API token in the page.

## Add a flag

1. Add its key to `FLAG_KEYS` in `packages/api-types/src/flags.ts`. Keys use letters, numbers and
   hyphens, such as `new-router`.
2. Create a boolean flag with the same key in the Flagship app, with `off` (false) as its default
   variant. A flag that doesn't exist in Flagship yet reads as off, so you can merge the code
   first.
3. Guard the feature in the API and in the dashboard, as below.

Every check falls back to off: with no binding, for a key Flagship doesn't have, and when
evaluation fails.

### In the API

```ts
import { isFlagOn, requireFlag } from "../flags.ts";

// A whole router: anyone without the flag gets 404, as if the routes didn't exist.
export const evaluationRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace, requireFlag("new-router"))
  .get("/", …);

// Or one branch inside a handler.
if (await isFlagOn(c, "new-router")) { … }
```

Run `requireFlag` after `requireUser` and `requireWorkspace`, so targeting rules see who is asking.
Each flag is evaluated once per request.

### In the dashboard

The workspace layout loads the flags with the workspace, so pages check them synchronously:

```tsx
import { requireFlagRoute } from "@/lib/flags";
import { Flag, useFlag } from "@/lib/use-flag";

const on = useFlag("new-router");

<Flag name="new-router">
  <Button>Evaluate</Button>
</Flag>;

// A whole page: anyone without the flag lands on Runners.
export const Route = createFileRoute("/_authed/_workspace/providers/$provider_/evaluate")({
  beforeLoad: requireFlagRoute("new-router"),
  …
});
```

Hiding UI isn't protection on its own, so guard the feature's API routes too. In the dev preview
without sign-in (`VITE_AUTH_DISABLED=true`), every flag is on. In the [public demo](demo.md), only the
flags in `DEMO_FLAGS` (`apps/web/src/lib/demo.ts`) are.

## Targeting

Every evaluation sends this context, which Flagship's targeting rules can match on:

| Attribute       | Value                                                     |
| --------------- | --------------------------------------------------------- |
| `targetingKey`  | The user's id. Percentage rollouts bucket on it.          |
| `userId`        | The user's id.                                            |
| `role`          | `operator` for operators, and left out for everyone else. |
| `workspaceId`   | The active workspace's id.                                |
| `workspaceSlug` | The workspace's GitHub account login, such as `acme`.     |

To turn a flag on for operators only (the people who see Admin, `user.role` in D1), add a rule
`role equals "operator"` that serves `on`, and keep the default variant off. To try a feature
yourself alone, use `userId equals "<your user id>"` instead.
Don't add personal data such as emails to the context.

## Change flags from the operator MCP server

Operators can read and change flags from an agent with the operator MCP server's `list_flags` and
`set_flag` tools (`apps/api/src/operator/flag-admin.ts`). `set_flag` turns a flag on or off for a
workspace, a user, the operators or everyone. Like the server's other changes, it previews first and
needs the preview's confirm token, and each change goes in the audit log. A workspace, user or
operators change replaces that target's own rule and goes first. An everyone change sets the
default variation and keeps the rules. A key in `FLAG_KEYS` that Flagship doesn't have yet is
created, off for everyone, so you can turn a new flag on without opening the dashboard.

The binding only evaluates, so these tools use Flagship's REST API with a token of their own. To
set it up:

1. In the Cloudflare dashboard, go to **Manage account › Account API tokens** and create a custom
   token named `relayrunner-api flags`.
2. Under **Permission policies**, set the resource to **Specified Flagship apps**, pick the
   "relayrunner" app, and give it **Flagship App Write** (which includes reading). Leave everything
   else off.
3. Store it as a secret on `relayrunner-api`:
   `cf workers secrets update relayrunner-api --name FLAGSHIP_API_TOKEN`.

The account and app ids are vars in `apps/api/wrangler.jsonc`. Without the token, both tools answer
that flags aren't set up. Staging has neither.

## Local development

`wrangler dev` evaluates flags against a local store that starts empty, so every flag is off.
Copy the real flags down with:

```sh
pnpm --filter @relayrunner/api flags:pull
```

To change a flag only on your machine, use `npx wrangler flagship flags … --local` from
`apps/api`. Tests run without the binding, so every flag is off unless a test passes a stub as
`FLAGS` (see `apps/api/src/flags.test.ts`).

## Retire a flag

Once a feature is on for everyone and working:

1. Remove the key from `FLAG_KEYS`. TypeScript then points at every remaining check.
2. Delete the checks, keeping the code path for "on", and deploy.
3. Delete the flag in Flagship.

The [public demo](demo.md) keeps its own list of released flags, `DEMO_FLAGS` in
`apps/web/src/lib/demo.ts`. Add a flag there when it goes on for everyone, and take it out when you
retire it.
