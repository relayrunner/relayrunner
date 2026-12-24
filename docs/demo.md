# Public demo

The public demo is the real dashboard (`apps/web`) built with sample data in place of the API, for
`relayrunner.dev/demo`. It has no API, database or sign-in behind it: the same sample data that
answers in the dev preview (`VITE_AUTH_DISABLED=true`) answers there. It's built from the same
code as the dashboard, so a change to a page changes the demo too.

CI builds and checks it on every pull request.

```sh
pnpm --filter @relayrunner/web build:demo   # static files in apps/web/dist-demo
pnpm exec playwright install chromium       # once
node scripts/demo-check.mjs                 # opens every page
pnpm --dir apps/web dev --mode demo         # the demo with hot reload, at localhost:5179/demo/
```

## How it's built

`vite build --mode demo` sets two constants in `apps/web/vite.config.ts`:

- `import.meta.env.DEMO` is true only in the demo. Check it for what only the demo does.
- `import.meta.env.SAMPLE_DATA` is true in the demo and in the dev preview. `authDisabled` in
  `src/lib/auth-client.ts` is the same value.

Both are constants when Vite builds, so the real dashboard's build drops the demo's code and all of
the sample data. Check the constant itself around an `import()` of sample data: through a variable
from another module, the build keeps the file.

The app sits under `/demo/`. Links through the router work as they are. For a file in `public/`, or
an address you give the browser yourself, start with `import.meta.env.BASE_URL`.

## How it's deployed

The Worker `relayrunner-demo` (`apps/web/wrangler.demo.jsonc`) serves the build as static files.
Workers Builds deploys it with `pnpm run deploy:demo` on a merge to main that touches `apps/web`,
`packages` or `providers`, where its prices come from. It has no preview URL, so to look at a
branch's demo, run it on your computer:

```sh
pnpm --filter @relayrunner/web build:demo
pnpm --dir apps/web exec wrangler dev --config wrangler.demo.jsonc   # localhost:8787/demo
```

To take the demo down, remove the Worker's route in Cloudflare. The site answers 404 there until its
links to `/demo` are gone too.

## Keep it fit for the public

Everything in `apps/web/src/lib/sample` can show on the demo.

- **Make up every name.** Use the people in `sample/people.ts`, the machines in
  `sample/machines.ts` and repos under `acme/`. No real person, GitHub login, machine or repo.
- **Say nothing about a real provider but its list price.** Its speed, wait times and failures in
  the sample are made up, so every provider gets the same ones for the same size of runner. Take
  prices from the price book (`linuxPrice` in `sample/shared.ts`), and leave out trust labels and
  compliance answers.
- **Give each new `GET` a sample answer** in `sample/answers.ts`. A missing one fails the check.
- **Send what needs an account to sign-up.** `SIGN_UP_URL` in `src/lib/demo.ts` is the address. A
  change that needs one, such as connecting a provider, throws a message that says so: add it to the
  first entry of `CHANGES` in `sample/answers.ts`. A control that can't do anything there, such as
  Feedback, is hidden.
- **Answer each new change the page waits on**, such as a removal that expects the row to go, in
  `CHANGES`. Keep what changed in memory, as `sample/machines.ts` and `sample/settings.ts` do, so it
  lasts until a reload.

## One set of numbers

Every count, minute and dollar comes from `sample/ledger.ts`: one list of 30 days of jobs and where
each ran. Each page's sample adds up that list its own way, so the total on Overview is the total on
Providers, and what the Router used is what Billing shows. To change what the workspace runs, change
`JOBS` there. A new report should read `sampleLanes(days)` too, never numbers of its own.
`sample/totals.test.ts` compares the pages.

## Released features

The demo turns on only the flags in `DEMO_FLAGS` (`src/lib/demo.ts`). A flag missing from that list
is off there, so unreleased work stays hidden. When a flag goes on for everyone, add it to the
list. When you retire a flag, take it out; the feature then shows without one.

## What the check covers

`scripts/demo-check.mjs` reads the pages from the route tree, opens each one and its tabs, and fails
on:

- an error message, an exception or an error in the console, such as a missing sample answer
- a request to the API or to another site
- a page without the demo's notice
- a link that leaves `/demo/`, or that goes to a GitHub account other than `acme` or ours

It can't tell a real person's name from a made-up one, and it doesn't press buttons. Look for both in
review.
