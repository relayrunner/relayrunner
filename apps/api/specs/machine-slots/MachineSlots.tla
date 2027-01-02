---------------------------- MODULE MachineSlots ----------------------------
(***************************************************************************)
(* How one connected machine's slots are shared out.                      *)
(* Adapted from docs/specs/machine-slots on claude/project-thread-xteo1x.  *)
(* Current handleFrame still sets running: 0 on hello, so Reconnect still  *)
(* expects NoWastedSend to fail. See docs/specs/machine-slots.md.          *)
(*                                                                         *)
(* This models the gateway side (MachineLink, apps/api/src/durable-objects/*)
(* machine-link.ts) and the CLI side (apps/cli/src/connection.rs) talking  *)
(* over one WebSocket. Routers in any number of workspaces ask the         *)
(* machine's MachineLink for a slot (reserve). Each call to a Durable      *)
(* Object runs alone between its storage reads and writes, so each action  *)
(* below happens all at once, as it does in the code.                      *)
(*                                                                         *)
(* What we check:                                                          *)
(*   NeverOverrun   the machine never runs more jobs than it has slots.    *)
(*   NoWastedSend   the gateway never sends a job to a machine that has    *)
(*                  no room for it. A refused job goes back in line        *)
(*                  (Router.requeueSent), and after MAX_REQUEUES (2) it    *)
(*                  ends as runner_failed.                                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Routes,          \* routes Routers might make for this machine, e.g. {r1, r2, r3}
    Slots,           \* hello.slots: jobs the machine runs at once
    AllowReconnect,  \* may the socket drop and come back (deploys, Wi-Fi, sleep)?
    AllowLapse,      \* may a hold run out (ROUTE_HOLD_MS, 10 minutes) before its job starts?
    HelloFix         \* the proposed fix: after hello, count the machine as full until its first `status`

VARIABLES
    \* ---- gateway: MachineLink's storage and session ----
    online,       \* a socket that said hello is open
    holds,        \* routes with a "hold:<route>" key (takeHold)
    seenRunning,  \* session.running: what the last `status` frame said
    \* ---- the socket, one FIFO queue each way ----
    toMachine,    \* `run` messages on their way to the CLI
    toGateway,    \* hello / status / job messages on their way to MachineLink
    \* ---- the machine: the CLI's own bookkeeping ----
    busy,         \* routes the CLI has taken a slot for (self.busy)
    started,      \* of those, the ones whose runner reported Started
    \* ---- where each route is ----
    phase

vars == <<online, holds, seenRunning, toMachine, toGateway, busy, started, phase>>

\* Messages, as in packages/machine-protocol/src/messages.ts
Hello        == [type |-> "hello"]
Status(n)    == [type |-> "status", running |-> n]
Started(r)   == [type |-> "started", route |-> r]
Failed(r)    == [type |-> "failed", route |-> r]
Finished(r)  == [type |-> "finished", route |-> r]
Run(r)       == [type |-> "run", route |-> r]

Phases == {"new",       \* not picked yet
           "held",      \* MachineLink took a hold for it
           "full",      \* MachineLink said no: the Router tries its next machine
           "sent",      \* `run` sent to the machine
           "running",   \* the CLI took it
           "refused",   \* the CLI turned it down: "already running N jobs"
           "lost",      \* the socket dropped with `run` still in flight (MachineLink.watchSent requeues it)
           "lapsed",    \* the hold ran out before the job was sent
           "done"}      \* the job finished

TypeOK ==
    /\ online \in BOOLEAN
    /\ holds \subseteq Routes
    /\ seenRunning \in 0..Cardinality(Routes)
    /\ busy \subseteq Routes
    /\ started \subseteq busy
    /\ phase \in [Routes -> Phases]

Init ==
    /\ online = TRUE
    /\ holds = {}
    /\ seenRunning = 0
    /\ toMachine = <<>>
    /\ toGateway = <<>>
    /\ busy = {}
    /\ started = {}
    /\ phase = [r \in Routes |-> "new"]

(***************************************************************************)
(* Gateway actions                                                         *)
(***************************************************************************)

\* MachineLink.reserve -> takeHold (apps/api/src/routing/routing.ts):
\*   no free slot when live holds + running >= slots.
Reserve(r) ==
    /\ online
    /\ phase[r] = "new"
    /\ IF Cardinality(holds) + seenRunning < Slots
          THEN /\ holds' = holds \cup {r}
               /\ phase' = [phase EXCEPT ![r] = "held"]
          ELSE /\ phase' = [phase EXCEPT ![r] = "full"]
               /\ UNCHANGED holds
    /\ UNCHANGED <<online, seenRunning, toMachine, toGateway, busy, started>>

\* The job's `queued` webhook arrives, the Router claims the route and calls
\* MachineLink.run, which mints a runner and sends `run`.
Send(r) ==
    /\ online
    /\ phase[r] = "held"
    /\ toMachine' = Append(toMachine, Run(r))
    /\ phase' = [phase EXCEPT ![r] = "sent"]
    /\ UNCHANGED <<online, holds, seenRunning, toGateway, busy, started>>

\* The hold's `until` passes (10 minutes) before the job got going: reserve()
\* deletes lapsed holds. Only possible when AllowLapse is on.
Lapse(r) ==
    /\ AllowLapse
    /\ r \in holds
    /\ phase[r] \in {"held", "sent"}
    /\ holds' = holds \ {r}
    /\ phase' = IF phase[r] = "held" THEN [phase EXCEPT ![r] = "lapsed"] ELSE phase
    /\ UNCHANGED <<online, seenRunning, toMachine, toGateway, busy, started>>

\* MachineLink.webSocketMessage -> handleFrame (machine-session.ts) and onJob.
Receive ==
    /\ online
    /\ toGateway # <<>>
    /\ LET m == Head(toGateway) IN
        /\ toGateway' = Tail(toGateway)
        /\ CASE m.type = "hello"  -> \* handleFrame: today hello sets running: 0
                    /\ seenRunning' = IF HelloFix THEN Slots ELSE 0
                    /\ UNCHANGED <<holds, phase>>
             [] m.type = "status" ->
                    /\ seenRunning' = m.running
                    /\ UNCHANGED <<holds, phase>>
             [] m.type = "started" -> \* onJob deletes the hold
                    /\ holds' = holds \ {m.route}
                    /\ UNCHANGED <<seenRunning, phase>>
             [] m.type = "failed" ->   \* onJob deletes the hold; the job goes back in line
                    /\ holds' = holds \ {m.route}
                    /\ phase' = [phase EXCEPT ![m.route] = "refused"]
                    /\ UNCHANGED seenRunning
             [] m.type = "finished" ->
                    /\ holds' = holds \ {m.route}
                    /\ UNCHANGED <<seenRunning, phase>>
    /\ UNCHANGED <<online, toMachine, busy, started>>

(***************************************************************************)
(* Machine (CLI) actions                                                   *)
(***************************************************************************)

\* connection.rs start_job: take a free slot and send `status`, or refuse.
CliRun ==
    /\ online
    /\ toMachine # <<>>
    /\ LET r == Head(toMachine).route IN
        /\ toMachine' = Tail(toMachine)
        /\ IF Cardinality(busy) < Slots
              THEN /\ busy' = busy \cup {r}
                   /\ toGateway' = Append(toGateway, Status(Cardinality(busy) + 1))
                   /\ phase' = [phase EXCEPT ![r] = "running"]
              ELSE /\ toGateway' = Append(toGateway, Failed(r))
                   /\ UNCHANGED <<busy, phase>>
    /\ UNCHANGED <<online, holds, seenRunning, started>>

\* The job's runner picks the job up and reports Started.
CliStarted(r) ==
    /\ online
    /\ r \in busy \ started
    /\ started' = started \cup {r}
    /\ toGateway' = Append(toGateway, Started(r))
    /\ UNCHANGED <<online, holds, seenRunning, toMachine, busy, phase>>

\* The job ends; its slot frees and the CLI sends `status`. The runner talks to
\* GitHub directly, so a job can finish while the socket is down.
CliFinish(r) ==
    /\ r \in started
    /\ busy' = busy \ {r}
    /\ started' = started \ {r}
    /\ phase' = [phase EXCEPT ![r] = "done"]
    /\ toGateway' = IF online
                      THEN toGateway \o <<Finished(r), Status(Cardinality(busy) - 1)>>
                      ELSE toGateway
    /\ UNCHANGED <<online, holds, seenRunning, toMachine>>

(***************************************************************************)
(* The connection                                                          *)
(***************************************************************************)

\* The socket drops: whatever is in flight is lost. Running jobs carry on.
Disconnect ==
    /\ AllowReconnect
    /\ online
    /\ online' = FALSE
    /\ toMachine' = <<>>
    /\ toGateway' = <<>>
    /\ phase' = [r \in Routes |->
                   IF \E i \in 1..Len(toMachine) : toMachine[i].route = r
                      THEN "lost" ELSE phase[r]]
    /\ UNCHANGED <<holds, seenRunning, busy, started>>

\* The CLI reconnects and sends hello, then status, as its first two frames
\* (connection.rs: `vec![Hello(hello), conn.status()]`).
Reconnect ==
    /\ AllowReconnect
    /\ ~online
    /\ online' = TRUE
    /\ toGateway' = <<Hello, Status(Cardinality(busy))>>
    /\ UNCHANGED <<holds, seenRunning, toMachine, busy, started, phase>>

Next ==
    \/ \E r \in Routes : Reserve(r) \/ Send(r) \/ Lapse(r) \/ CliStarted(r) \/ CliFinish(r)
    \/ Receive
    \/ CliRun
    \/ Disconnect
    \/ Reconnect

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* The properties TLC checks in every reachable state                      *)
(***************************************************************************)

\* The machine itself never runs more jobs than it has slots.
NeverOverrun == Cardinality(busy) <= Slots

\* The gateway never hands the machine a job it has to turn down.
NoWastedSend == \A r \in Routes : phase[r] # "refused"

=============================================================================
