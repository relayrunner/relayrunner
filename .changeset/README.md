# Changesets

Pending releases of the `relayrunner` npm package (the CLI in `apps/cli`), of
`@relayrunner/mac` (the Mac app in `apps/mac`) and of
`@relayrunner/provider-check` (the Provider API check in
`providers/provider-check`). Each has its own version.

## Adding a changeset

A PR that changes what the CLI does for people who install it adds a file here:

```sh
pnpm changeset
```

Or write `.changeset/<slug>.md` by hand:

```md
---
"relayrunner": minor
---

What changed, written for someone who runs the CLI.
```

A PR that changes the Mac app names `"@relayrunner/mac"` instead (or as well),
written for someone who uses the app. A PR that changes the Provider API check
names `"@relayrunner/provider-check"`.

Use `patch` for fixes, `minor` for new features and `major` for breaking
changes. Those three are the only packages a changeset may name. The API, web
app and other workspace packages are private and deploy through Workers Builds,
so they never get a changeset. `pnpm changeset:lint` (run in CI) rejects any
other name.

## Release flow

1. Merge PRs with changesets to `main`.
2. The **Release** workflow (`.github/workflows/publish-npm.yml`) opens or
   updates a `chore: version packages` PR that bumps `apps/cli/package.json`
   and writes `apps/cli/CHANGELOG.md`.
   It bumps `apps/mac/package.json` and writes `apps/mac/CHANGELOG.md` too when
   the Mac app has changesets.
3. Merging that PR publishes `relayrunner` to npm with trusted publishing (no
   npm token), then tags `v<version>` and creates a GitHub release.
4. When the version PR bumped the Mac app, release it by hand: the workflow
   can't, because it has to be signed and notarized. On a Mac whose keychain
   holds the release credentials (a Developer ID Application certificate, a
   notarytool profile and Sparkle's private key; see
   [apps/mac/README.md](../apps/mac/README.md#release)), check out that commit
   of `main` with a clean tree and run `apps/mac/scripts/release.sh`. It makes
   the `mac-v<version>` GitHub release, bumps the Homebrew cask and opens a
   `chore(mac): release RelayRunner for Mac <version>` PR with the new appcast.
5. Merge the appcast PR. Installed apps offer the update once the site deploys.

### When a CLI release waits for a Mac

The Release workflow builds the CLI for Linux and Windows on GitHub's runners,
and for both kinds of Mac in one job on a GitHub Mac runner. Those can be hard
to get. If the **Build for macOS** job stays queued, an admin or maintainer
with an Apple silicon Mac can build the Mac binaries there instead:

```sh
pnpm release:cli:mac:dry-run   # only build and check the commit you're on
pnpm release:cli:mac           # and finish the release with them
```

It needs rustup (`brew install rustup`; Homebrew's `rust` can't build for Intel)
and a signed-in `gh`. It builds the commit that's being
released in a temporary worktree, uploads the binaries to a draft GitHub
release, then cancels the waiting run and starts it again. The workflow uses
them only if an admin or maintainer uploaded them and the CLI's source matches,
and publishes to npm the same way as always. npm's provenance then covers the
publish, but GitHub didn't build those two binaries.

Don't edit the `version` in `apps/cli/package.json` or `apps/mac/package.json`
by hand; changesets owns them.
