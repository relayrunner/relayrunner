------------------------------ MODULE RunnerPick ------------------------------
(***************************************************************************)
(* The backbone of how the Router picks a runner: one job asks for an os, *)
(* an arch and a number of CPUs, and the Router walks the runner order and *)
(* takes the first step that can run it. Generated from runner-pick.md:    *)
(* every R and P number below is that document's, and so are the layers   *)
(* this slice leaves out.                                                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
  Hosted,     \* hosted providers, GitHub included
  Catalog,    \* [Hosted -> SUBSET Shapes]: the runner sizes each provider sells
  Blockable,  \* the hosted providers that can be blocked (every one but GitHub)
  Machines,   \* self-hosted machines
  Shape,      \* [Machines -> Shapes]: each machine's os, arch and cpus
  Orders,     \* the runner orders the checker tries
  Jobs,       \* the job shapes the checker tries
  Mutation    \* "none", or the rule a broken configuration changes

Shapes == [os : {"linux", "macos"}, arch : {"x64", "arm64"}, cpus : Nat]

\* The runner order is a list of steps. "machine" is the workspace's own machines.
Steps == {"machine"} \cup Hosted

VARIABLES
  order,   \* the workspace's runner order
  job,     \* the shape the job asks for in relay.yml
  down,    \* machines that are offline or paused, and providers that are blocked
  idx,     \* the step of the order the walk is on
  answer   \* "picking" until the walk answers: a runner, or none

vars == <<order, job, down, idx, answer>>

Picking == [kind |-> "picking"]
NoRunner == [kind |-> "none"]
Runner(step, m, shape) == [kind |-> "runner", step |-> step, m |-> m, shape |-> shape]

-----------------------------------------------------------------------------
(* What a step can do for the job *)

\* R1. A runner shape is right for the job: same platform, and at least the CPUs it asked for.
Fits(s) == s.os = job.os /\ s.arch = job.arch /\ s.cpus >= job.cpus

Up(x) == x \notin down

\* R2, R3. Whether a step can run the job: a machine that is up and fits, or a provider that is
\* up and sells a size that fits.
CanTake(step) ==
  IF step = "machine" THEN \E m \in Machines : Up(m) /\ Fits(Shape[m])
  ELSE Up(step) /\ \E s \in Catalog[step] : Fits(s)

-----------------------------------------------------------------------------
(* The walk, as the Router does it (decideRoute). A mutation changes only *)
(* these rules, never the properties below.                               *)

WalkFits(s) ==
  IF Mutation = "ignore_cpus" THEN s.os = job.os /\ s.arch = job.arch ELSE Fits(s)
WalkUp(x) == Mutation = "ignore_down" \/ Up(x)

\* The sizes provider p sells that fit the job, and the one it picks: the smallest.
Sizes(p) == {s \in Catalog[p] : WalkFits(s)}
Pick(p) ==
  IF Mutation = "largest" THEN CHOOSE s \in Sizes(p) : \A t \in Sizes(p) : s.cpus >= t.cpus
  ELSE CHOOSE s \in Sizes(p) : \A t \in Sizes(p) : s.cpus <= t.cpus

Step == order[idx]
Walking == answer = Picking /\ idx <= Len(order)

WalkMachines == {m \in Machines : WalkUp(m) /\ WalkFits(Shape[m])}
WalkCanTake ==
  IF Step = "machine" THEN WalkMachines # {} ELSE WalkUp(Step) /\ Sizes(Step) # {}

Init ==
  /\ order \in Orders
  /\ job \in Jobs
  /\ down \in SUBSET (Machines \cup Blockable)
  /\ idx = 1
  /\ answer = Picking

\* R2. The machine step: any machine that is up and fits takes the job.
TakeMachine ==
  /\ Walking /\ Step = "machine"
  /\ \E m \in WalkMachines : answer' = Runner("machine", m, Shape[m])
  /\ UNCHANGED <<order, job, down, idx>>

\* R3. A hosted step: the provider is up and sells a size that fits.
TakeHosted ==
  /\ Walking /\ Step # "machine" /\ WalkCanTake
  /\ answer' = Runner(Step, "none", Pick(Step))
  /\ UNCHANGED <<order, job, down, idx>>

\* R4. The step can't run the job, so the walk moves on.
Skip ==
  /\ Walking /\ ~WalkCanTake
  /\ idx' = idx + 1
  /\ UNCHANGED <<order, job, down, answer>>

\* R5. The walk passed the end of the order: the job gets no runner.
GiveUp ==
  /\ answer = Picking /\ idx > Len(order)
  /\ answer' = NoRunner
  /\ UNCHANGED <<order, job, down, idx>>

Next == TakeMachine \/ TakeHosted \/ Skip \/ GiveUp

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

-----------------------------------------------------------------------------
(* Properties *)

TypeOK ==
  /\ job \in Shapes
  /\ down \subseteq Machines \cup Blockable
  /\ idx \in 1..(Len(order) + 1)
  /\ answer \in {Picking, NoRunner} \cup
       [kind : {"runner"}, step : Steps, m : Machines \cup {"none"}, shape : Shapes]

Got == answer.kind = "runner"

\* P1. The runner has the platform the job asked for.
RightPlatform == Got => answer.shape.os = job.os /\ answer.shape.arch = job.arch

\* P2. The runner has at least the CPUs the job asked for.
EnoughCpus == Got => answer.shape.cpus >= job.cpus

\* P3. The runner is real and up: a machine that isn't offline or paused, with its own shape,
\* or a size an unblocked provider sells.
RealAndUp ==
  Got =>
    IF answer.step = "machine"
    THEN Up(answer.m) /\ answer.shape = Shape[answer.m]
    ELSE Up(answer.step) /\ answer.shape \in Catalog[answer.step]

\* P4. From a hosted provider, the job gets the smallest size that fits.
SmallestThatFits ==
  Got /\ answer.step # "machine" =>
    \A s \in Catalog[answer.step] : Fits(s) => answer.shape.cpus <= s.cpus

\* P5. The runner comes from a step in the order, and no earlier step could have run the job.
FirstFit ==
  Got =>
    \E i \in 1..Len(order) :
      /\ order[i] = answer.step
      /\ \A k \in 1..(i - 1) : ~CanTake(order[k])

\* P6. The job gets no runner only when no step in the order could run it.
NoRunnerOnlyWhenNothing ==
  answer = NoRunner => \A i \in 1..Len(order) : ~CanTake(order[i])

\* P7. Every pick ends with an answer.
EveryJobAnswered == <>(answer # Picking)
=============================================================================
