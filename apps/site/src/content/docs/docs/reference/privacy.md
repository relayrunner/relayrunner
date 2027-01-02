---
title: Data and privacy
description: What RelayRunner sees and stores about your jobs, repos and machines.
---

RelayRunner needs to know about your jobs to route them, but not what's in them. Here's what it sees. The [Privacy Policy](/privacy) has the full detail.

## What we store

- **Your account**: your GitHub user id, username, name, email and avatar.
- **Workspaces**: their members and roles.
- **Repositories**: names, ids and whether each is public or private, for the GitHub accounts you connect.
- **Runs and jobs**: repo, workflow and job names, who triggered them, status, timings, and where each job was routed and why.
- **Machines**: name, OS and hardware, and when each was last online.
- **Actions usage**: minutes and amounts per repo from GitHub billing, where the App has permission.
- **Feedback and crash reports**: what you send us. After a crash, the Mac app shows you the whole report and asks before sending it. A report holds versions, the error and where in the code it happened, with no repos, paths or logs, and no name or email unless you include them.

## What it never gets

- **Your code.** The App can only read `relayrunner.yml`. The one exception is lint: it reads a commit with the lint job's own token, or through the separate Checks App if you install it, lints it in a sandbox with no internet access and discards it.
- **Secrets, and a copy of your logs.** Jobs on your machines use GitHub's runner, which talks to GitHub directly. When you open a failed job, the dashboard reads the end of its log from GitHub to show you, and doesn't keep it. If an owner or admin turns on [job logs or a log archive](/docs/dashboard/telemetry#job-logs), each finished job's log streams from GitHub to the endpoint or bucket they chose, with no copy kept.
- **Your artifacts, apart from test reports.** To name the tests that failed on a pull request, it can read the artifacts named like [test reports](/docs/reference/repo-config#commentsfailing-tests). It keeps the test names, not the files.
- **Provider accounts.** A routed job only gets a label. The provider, such as GitHub or Depot, runs it under your agreement with them.

## AI

AI is on by default, and an owner or admin can turn it off. It reads job names and the end of failed jobs' logs to explain failures. Cloudflare runs the model, keeps nothing and trains on nothing. See [AI](/docs/dashboard/ai).

## Who sees it

Members of a workspace see its machines, runners, activity and usage. The maintainers who run the service can see accounts and workspaces when they need to, to support you or keep it running. Nothing is sold. Product analytics go to PostHog by account ID, with IDs and counts but never repo, runner or people names. Turn them off in **Settings → Profile**. On this site, analytics uses a cookie only in countries that allow it without asking first, and you can [turn it off](/privacy#website-and-cookies).

## Platform-wide numbers

When a job never gets a runner, or a provider stops starting your jobs, RelayRunner can tell you if that's happening across the platform too, so you know it isn't just you. It counts the jobs it has seen in the last 24 hours, routed or not, for one provider's Linux, Windows or macOS runners. Your own jobs are left out of what you see, and count toward what others see.

It only ever says "more than 10%" or "more than 20%". It never gives the exact number, names a workspace, repo or person, or says how many are behind it. At least 5 other GitHub accounts must have run jobs there. At least 3 of them, and more than that same percentage of all of them, must be over it with their own jobs too, so one busy workspace can't set it off alone.

## Where it lives

The service runs on Cloudflare, and a copy of its data is kept in a PlanetScale database in the United States. Data is kept while you use the service.

## Delete your data

Delete your account from **Settings → Profile** in the dashboard. Email [privacy@relayrunner.dev](mailto:privacy@relayrunner.dev) to get a copy of your data or for anything else you want deleted. See [Remove RelayRunner](/docs/dashboard/remove) for switching off each part.
