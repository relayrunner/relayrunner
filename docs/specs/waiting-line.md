# Waiting line

This is the readable spec for jobs that wait for a full machine. The TLA+ model in `apps/api/specs/waiting-line/` is written from it. Property tests run generated lines against `waitingLine` and `waitsForMachine`, and a drain check runs against the real Router.

## Scope

When `decideRoute` finds no runner and some machine that fits was online but full, the Router puts the job in a waiting line and answers with a route label. `drain` later gives free slots to waiting jobs, longest-waiting first.

This spec covers who waits, line order, expiry, and the rule that a job is never both in line and on a route. It leaves out the 5-minute give-up timer's interaction with GitHub, and re-runs.

## Rules

**R1. Who waits.** A pick waits only when it has no runner and some skipped step is `machine_full`. A last-resort runner means the pick does not wait. (`waitsForMachine`)

**R2. Line order.** Waiting jobs are kept longest-waiting first. A job older than `ROUTE_TTL_MS` is dropped. (`waitingLine`)

**R3. Drain.** Drain tries waiting jobs longest-waiting first. A job a machine takes leaves the line and gets a route under the same id. (`Router.drain`)

**R4. Re-read before write.** `noMachine` reads `wait:<id>` again before it writes. If another drain already gave the job a machine, the waiting entry is gone and is not written back. (`Router.noMachine`)

**R5. One machine.** A job is sent to at most one machine.

## Properties

**P1. Wait only for a full machine.** `waitsForMachine` is true only for a failed pick that skipped a full machine.

**P2. Oldest first.** `waitingLine` never puts a later job ahead of an earlier one, and never keeps an expired job.

**P3. Line or route.** A job is never both in the waiting line and on a route.

**P4. One machine.** Drain never sends the same job to two machines.

## What earlier work found

On `70f63fc`, overlapping drains could write a handed-off job back into the line, and a later drain could send it to a second machine. Current `noMachine` re-reads the waiting entry before it writes. The model and the drain check follow that code. If the re-read is removed, those checks should fail.
