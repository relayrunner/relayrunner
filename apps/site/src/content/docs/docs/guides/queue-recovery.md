---
title: Can you reroute a queued GitHub Actions job?
description: Check the requested runner and relay decision to see whether a queued job can recover automatically or needs a fresh run.
sidebar:
  label: Queued job recovery
---

A job already waiting for a GitHub-hosted runner stays in that queue. Changing the runner order affects the next routing decision. If a third-party runner provider never picks up a job that a relay sent there, the Router can sometimes recover that same job by re-running its relay.

## Find out which queue holds the job

Open the job in **Actions** and read **Requested labels**. In **Activity**, find the same run and open **Show why**. Look for the relay that chose the label. A relay elsewhere in the workflow doesn't prove it routed this job.

| What you find                             | What to do                                                                                                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub-hosted, such as `ubuntu-latest`    | Let this attempt wait or arrange a fresh run after [configuring overflow](/docs/guides/github-actions-capacity).                                                                                    |
| A third-party label directly in `runs-on` | Check the provider's repository access and capacity. The job has no relay to choose a different destination.                                                                                        |
| A third-party label from a relay          | Check the pickup and retry history below before starting another run.                                                                                                                               |
| Runner added from GitHub                  | After five minutes, the Router can end the attempt and re-run the relay once the run finishes. Check [which jobs qualify](/docs/concepts/routing#when-a-runner-you-added-doesnt-start-a-job) first. |
| Machine connected with the agent          | Check [busy and offline machines](/docs/concepts/routing#when-every-machine-is-busy). A busy machine can free a slot without a retry.                                                               |
| No runner request yet                     | Check approvals, dependencies and workflow concurrency in [the waiting guide](/docs/guides/waiting-for-runner).                                                                                     |

## What does automatic recovery look like?

Suppose a relay chose a third-party provider first and allowed GitHub second. The provider's app lost access to the repository. No runner starts the job.

1. The Router checks for pickup. A provider with no successful history in the repository can get as little as one minute when the relay can run again and another step fits. An established provider normally gets ten minutes. [Some jobs wait longer](/docs/concepts/routing#when-a-provider-cant-see-the-repo) when ending the attempt could disrupt other work.
2. For an eligible job, the Router ends the attempt with a message naming the provider. Other jobs in the run can still be working. GitHub must finish the run before the retry starts.
3. The Router re-runs the relay. Check **Activity** for the new decision and confirm the job starts on GitHub. If no alternative fits, read the routing failure before trying again. Follow the job message if it asks you to **Re-run all jobs**.

A single missed pickup can trigger recovery. The [three consecutive failures rule](/docs/concepts/routing#when-a-provider-stops-picking-up-jobs) separately determines when to skip a runner type for future work. A test that starts and fails follows the [retry rules](/docs/concepts/routing#automatic-retries).

## Before starting a replacement run

Check for a pending automatic retry and any steps that already published artifacts or deployed changes. Avoid duplicating those effects. [Re-running a job alone](/docs/concepts/routing#re-running-a-job) can reuse its old label. To apply a changed order, run the relay again with the job. If you changed the workflow file, start a fresh run on the updated commit.
