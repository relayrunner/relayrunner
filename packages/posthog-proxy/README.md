# @relayrunner/posthog-proxy

Forwards `/ingest/*` on our own domains to PostHog (US cloud), so analytics requests are
first-party and ad blockers don't drop them. The site Worker (`apps/site`) and the dashboard Worker
(`apps/web`) both call `proxyPostHog` for `/ingest/*`, and their posthog-js clients use
`api_host: "/ingest"`. Nothing here names our domain, so a domain move needs no change.

The Workers answer two paths themselves. `/ingest/region` says `{ "cookies": boolean }`, from
the visitor's country (`src/region.ts`). Where it's `true`, posthog-js keeps its ID in a cookie on the
root domain, which joins a visitor's site pages to their account once they sign in. Everywhere else,
and when the country is unknown, nothing is stored in the browser, so no page needs a cookie banner.
`/ingest/choice` saves the privacy page's opt-out in a cookie both apps follow (`src/choice.ts`).
