# Runner pool status

The [ARC connector](relayrunner-connector-arc/README.md) reports the status of a pool that can wake up when GitHub assigns a job. Other autoscalers can use the same [status endpoint](../apps/api/src/routes/runner-pools/status.ts). The API stores the latest report for each pool. By default a pool only reports status. You can opt a private repository into routing when you register the pool.

## Register a pool

Apply the [runner pool migration](../apps/api/migrations/20270121000000_runner_pool.sql) before using these routes. Sign in as an owner or admin of the active workspace. For cookie-authenticated writes, send the same `Origin` as the API or the configured sign-in origin.

| Method   | Path                               | Purpose                                                                        |
| -------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| `POST`   | `/api/runner-pools`                | Set a name, slot ceiling and optional routing settings.                        |
| `GET`    | `/api/runner-pools`                | List this workspace's pools, most recent status and estimated available slots. |
| `POST`   | `/api/runner-pools/{poolId}/token` | Replace the reporting token and clear the previous status.                     |
| `DELETE` | `/api/runner-pools/{poolId}`       | Remove the pool and revoke its token.                                          |

For example, send `{"name":"Linux builds","slots":5}` to create a pool. The response contains `id`, `name`, `slots` and a one-time copy of `token`. Set the connector's `--pool-id` to `id` and mount the token as a Secret. Only creation and rotation return a token. The database stores its hash.

Before the first report and after expiry or rotation, the pool shows `unknown` with zero available slots. For a ready pool, `capacity.slots` is the lower of the registered and reported limits. The API subtracts assigned jobs and [active reservations](#how-reservations-work) to calculate `available`.

## Compare the two reservation strategies

The default stores reports and reservations in SQL. To try [RunnerPoolLink](../apps/api/src/durable-objects/runner-pool-link.ts), include `"coordination": "link"` when you register a pool with `POST /api/runner-pools`.

```json
{
  "name": "Linux builds",
  "slots": 5,
  "coordination": "link",
  "routing": { "repositoryId": 501, "runnerGroupId": 71 }
}
```

Each linked pool gets one Durable Object that stores its latest report and reservations. The API keeps the registration, token hash and repository access in the app database. The connector uses the same outbound HTTPS requests either way. You can see `"coordination": "link"` in the registration response and pool list.

Choose one strategy per scale set when you register it. Two registrations for the same set would count the same capacity twice. If the object is unreachable, the router skips that pool and tries the next eligible runner.

## Route jobs to a dedicated pool

**Dedicate one scale set to jobs that use the relay.** Give it its own GitHub runner group, limit access to the intended private repository and disable public repository access. Protect changes to the repository’s workflows. A job that names the scale set directly can take the last slot between reports. GitHub enforces runner group access, but other workflows in an allowed repository can still bypass the relay.

1. Register the pool with the numeric GitHub repository and organization runner group IDs. Use one registration per scale set so all picks share the same reservations.

   ```json
   {
     "name": "Linux builds",
     "slots": 5,
     "routing": { "repositoryId": 501, "runnerGroupId": 71 }
   }
   ```

2. Copy the returned `routing.label` into the scale set's GitHub dispatch configuration. For ARC, set `runnerScaleSetName` to that label and `runnerGroup` to the name of the group you registered. Keep the label unique across groups and individual runners. Check that the connector watches this exact scale set. The API can check group permissions, but it cannot verify the label-to-group mapping when there are zero workers.
3. Put **Self-hosted** before your fallback in the runner order. Use the generated label as the relay's only `machine` input value. For example, replace the example label below with yours. Keep the build job’s `runs-on` pointed at the relay output.

   ```yaml
   with:
     machine: rr-scale-550e8400-e29b-41d4-a716-446655440000
     github: ubuntu-latest
   ```

Only a shared or unrestricted Self-hosted step can pick the pool. Generic `self-hosted` requests, batch relays and platform or CPU requirements cannot select it. The router checks the active organization installation, private repository and runner group at pick time. Use GitHub’s **Selected repositories** setting. The router skips groups with workflow restrictions because it cannot verify workflow access. If GitHub cannot confirm access, the report expires or no slot remains, the router tries the next eligible step. Include a fallback if you want the job to run when the pool is full.

## What the receiver accepts

A connector sends an HTTPS `PUT /api/runner-pools/{poolId}/status` with its pool token in the `Authorization` header using the Bearer scheme. Send `application/json` with at most 4096 bytes. A successful write returns `204`. For example, this pool has accepted three jobs and has yet to start them.

```json
{
  "observedAt": "2026-12-31T16:00:38Z",
  "sampledAt": "2026-12-31T16:00:30Z",
  "status": "ready",
  "capacity": { "slots": 6, "assigned": 3, "running": 0 }
}
```

| Status        | Signal                                                      | Routing effect            |
| ------------- | ----------------------------------------------------------- | ------------------------- |
| `ready`       | The pool can receive jobs, subject to its limit.            | Estimate remaining slots. |
| `unavailable` | The connector observed a disabled pool or stopped listener. | Skip immediately.         |
| `unknown`     | The connector could not establish the pool's state.         | Skip immediately.         |

Only `ready` carries counts. As in the [machine protocol](../packages/machine-protocol/src/messages.ts), `slots` counts how many jobs can run at once and `running` counts jobs executing now. A pool also reports `assigned` because jobs waiting for workers to start already occupy slots. A full pool still reports `ready` with zero free slots. The ARC connector estimates `assigned` from the [Kubernetes resources](relayrunner-connector-arc/README.md#how-the-connector-estimates-capacity), which can lag GitHub dispatch.

The pool needs a finite slot limit and a way to wake workers when a job arrives.

Use `observedAt` to order reports from a single writer. Send `sampledAt` for cached measurements, using the oldest input. A repeated reading of unchanged data must retain the original sample time. The API returns `409` for older reports or conflicting values at the same timestamp. An exact replay succeeds without extending freshness. The API rejects observations more than five seconds in the future and samples from after the observation.

The API checks freshness on receipt and on each read. A report expires 90 seconds after the oldest sample, or after the observation for direct measurements.

## Test a connector against the API

Build the [ARC image](relayrunner-connector-arc/README.md#run-in-kubernetes) and run this from the repository root with a local Docker engine that supports host networking and OpenSSL available. The test runs once for each strategy using a temporary database, in-memory Durable Object storage and a local Kubernetes fixture. After the runners return to zero, six concurrent jobs compete for five slots. The test checks that five picks reserve the pool and one falls back to GitHub. It uses local responses for GitHub permissions and never dispatches a workflow.

```sh
RELAYRUNNER_CONNECTOR_ARC_IMAGE=relayrunner-connector-arc:local \
RELAYRUNNER_CONNECTOR_ARC_PLATFORM=linux/amd64 \
  pnpm exec vitest run apps/api/src/runner-pools/local-connector.test.ts
```

## How reservations work

The router reserves one slot before returning a pool label. By default, a single SQL statement checks access and capacity and takes the slot. For linked pools, the object serializes picks, rechecks access in the database and writes the reservation to its own storage. In both cases only one pick can take the last slot. Retries of the same pick keep one reservation. The connector only reports status and cannot grant access or release a reservation.

```text
available = max(0, min(registered slots, reported slots) - assigned - held)
```

For example, six effective slots, three assignments and one reservation leave two available slots. Running jobs already count as assigned. The pool list shows `held` separately from `capacity.assigned`.

A reservation lasts up to two minutes. A completed or cancelled workflow run releases holds for that attempt. The router also releases a pick it knows was interrupted before it could answer. Token rotation clears the report and preserves pending holds.

An increase in `assigned` could come from a direct workflow. Since the connector sends counts without job identities, the router keeps the reservation even if the job may already be in the count. This can temporarily understate free capacity. A job that takes longer than two minutes to appear can outlast its reservation.

If you must share a pool, set the registered ceiling below the autoscaler's limit to leave headroom. External jobs can still take capacity after a sample. Reservations govern relay picks only. GitHub assigns jobs and the autoscaler manages workers. A later report affects future picks and cannot move a job already queued on GitHub.
