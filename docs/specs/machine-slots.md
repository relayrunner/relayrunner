# Machine slots

This is the readable spec for how one connected machine's slots are shared. The TLA+ model in `apps/api/specs/machine-slots/MachineSlots.tla` is written from it. Property tests run generated hold sequences against the real `takeHold`.

Conflicts and open findings are listed in [conflicts.md](conflicts.md).

## Scope

A machine runs `slots` jobs at once. Each workspace's Router asks that machine's MachineLink to hold a slot before it answers a pick. The hold lasts until the machine reports the job started or failed, or until `ROUTE_HOLD_MS` (10 minutes). The CLI refuses a job when it is already running `slots` jobs.

This spec covers reserve, send, start, finish, hold lapse, and a socket that drops and reconnects. It leaves out which machine a Router prefers, and the waiting line.

## Rules

**R1. Hold.** `takeHold` grants a hold when live holds plus the jobs the machine reports running are fewer than its slots. Taking the same route's hold again renews it. A lapsed hold does not count. (`takeHold`, `MachineLink.reserve`)

**R2. Send.** After the job's `queued` webhook, the Router asks MachineLink to send the job. Send does not itself check slots.

**R3. CLI slots.** The CLI takes a free slot, or refuses the job when every slot is busy. (`start_job` in `apps/cli/src/connection.rs`)

**R4. Hello.** On `hello`, MachineLink currently sets `running` to 0 until the next `status`. (`handleFrame`)

**R5. Late start.** `Router.claim` accepts a route until `ROUTE_TTL_MS`, which is longer than `ROUTE_HOLD_MS`. A job whose hold has lapsed can still be sent.

## Properties

**P1. Never overrun.** The machine never runs more jobs than it has slots. The CLI's own check keeps this even when the gateway is wrong.

**P2. No wasted send.** The gateway never sends a job the machine has to turn down. A refused job goes back in line, and after `MAX_REQUEUES` it ends as `runner_failed`.

**P3. Hold respects capacity.** `takeHold` returns null when live holds plus running jobs already fill the slots, unless the same route is renewing.

## Configurations

| Config    | What it allows                                                   | Expected today                               |
| --------- | ---------------------------------------------------------------- | -------------------------------------------- |
| Base      | no drops, no lapses                                              | P1 and P2 hold                               |
| Reconnect | the socket may drop and come back                                | P2 fails, because hello sets `running` to 0  |
| Lapse     | a hold may run out before the job starts                         | P2 fails                                     |
| HelloFix  | reconnect, counting the machine as full until the first `status` | P1 and P2 hold. This fix is not in the code. |

P1 holding is not enough to call reconnect safe. The reconnect and lapse findings stay open until the code changes.
