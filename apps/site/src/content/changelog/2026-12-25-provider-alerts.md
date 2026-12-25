---
title: Know when a provider stops starting jobs
date: 2026-12-25
type: Reliability
description: Get an email when a provider stops starting your jobs, let your AI agent or the CLI see open alerts, and tell these jobs apart in your telemetry.
---

- **An email when a provider stalls.** When the last 3 or more jobs you sent to one of a provider's runner types didn't start, owners and admins get an email with what the Router is doing about it and what to check. It shares the switch for long job waits. See [Email alerts](/docs/dashboard/alerts#when-a-provider-stops-starting-jobs).
- **Agents notice too.** The [MCP server](/docs/reference/mcp) has a `list_alerts` tool, and its answers about your runners, runs and activity mention any open alert.
- **Clearer telemetry.** Jobs that RelayRunner ended because a provider didn't start them have a `relayrunner.ended_reason`, so you can leave them out of your failure rate. See [Telemetry](/docs/dashboard/telemetry#jobs-relayrunner-ended).
- **No second wait.** When the Router re-runs a job that a provider didn't start and nothing else can take it, the job now fails with the reason. It no longer goes back to wait on the same provider. See [When a provider can't see the repo](/docs/concepts/routing#when-a-provider-cant-see-the-repo).
- **Last resorts show up.** When nothing else in your runner order can take a job, the Router sends it to a provider it was skipping. The job's route in **Activity** now says so, with why every other step couldn't take it.
