# @relayrunner/signup-source

Carries where a visitor came from to their new account, without storing anything in the browser.

1. The site and the public demo read the source on the page someone arrives on: the campaign tags in
   its URL, the site that linked to it, and the page itself. They add it to the links to our other
   pages and to the dashboard, as `rr_from`. The next page reads it and takes it out of the address
   bar, so a copied URL doesn't pass on someone else's source.
2. The dashboard passes it to the API with the sign-in (Better Auth's OAuth state) or the App
   install (its signed `state`).
3. The API saves it for a new user (`user_signup_source`), and the Slack signup ping and PostHog's
   `signed_up` event include it.

Nothing is read when the browser sends Global Privacy Control. The source is lost when someone
types the dashboard's address, comes back another day, or signs up from a link the CLI opened: that
one shows the page they arrived on, such as `app.relayrunner.dev/device`, and no referrer.
