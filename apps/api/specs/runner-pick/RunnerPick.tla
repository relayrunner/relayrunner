------------------------------ MODULE RunnerPick ------------------------------
(***************************************************************************)
(* Shape backbone of the runner pick, from docs/specs/runner-pick.md.     *)
(* One job asks for an os, an arch and CPUs. The Router walks the order    *)
(* and takes the first step that can run it. Last resort is in RouterWalk. *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS
  Hosted,
  Catalog,
  Blockable,
  Machines,
  Shape,
  Orders,
  Jobs,
  Mutation

Shapes == [os : {"linux", "macos"}, arch : {"x64", "arm64"}, cpus : Nat]
Steps == {"machine"} \cup Hosted

VARIABLES order, job, down, idx, answer
vars == <<order, job, down, idx, answer>>

Picking == [kind |-> "picking"]
NoRunner == [kind |-> "none"]
Runner(step, m, shape) == [kind |-> "runner", step |-> step, m |-> m, shape |-> shape]

Fits(s) == s.os = job.os /\ s.arch = job.arch /\ s.cpus >= job.cpus
Up(x) == x \notin down

CanTake(step) ==
  IF step = "machine" THEN \E m \in Machines : Up(m) /\ Fits(Shape[m])
  ELSE Up(step) /\ \E s \in Catalog[step] : Fits(s)

WalkFits(s) ==
  IF Mutation = "ignore_cpus" THEN s.os = job.os /\ s.arch = job.arch ELSE Fits(s)
WalkUp(x) == Mutation = "ignore_down" \/ Up(x)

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

TakeMachine ==
  /\ Walking /\ Step = "machine"
  /\ \E m \in WalkMachines : answer' = Runner("machine", m, Shape[m])
  /\ UNCHANGED <<order, job, down, idx>>

TakeHosted ==
  /\ Walking /\ Step # "machine" /\ WalkCanTake
  /\ answer' = Runner(Step, "none", Pick(Step))
  /\ UNCHANGED <<order, job, down, idx>>

Skip ==
  /\ Walking /\ ~WalkCanTake
  /\ idx' = idx + 1
  /\ UNCHANGED <<order, job, down, answer>>

GiveUp ==
  /\ answer = Picking /\ idx > Len(order)
  /\ answer' = NoRunner
  /\ UNCHANGED <<order, job, down, idx>>

Next == TakeMachine \/ TakeHosted \/ Skip \/ GiveUp
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ job \in Shapes
  /\ down \subseteq Machines \cup Blockable
  /\ idx \in 1..(Len(order) + 1)
  /\ answer \in {Picking, NoRunner} \cup
       [kind : {"runner"}, step : Steps, m : Machines \cup {"none"}, shape : Shapes]

Got == answer.kind = "runner"
RightPlatform == Got => answer.shape.os = job.os /\ answer.shape.arch = job.arch
EnoughCpus == Got => answer.shape.cpus >= job.cpus
RealAndUp ==
  Got =>
    IF answer.step = "machine"
    THEN Up(answer.m) /\ answer.shape = Shape[answer.m]
    ELSE Up(answer.step) /\ answer.shape \in Catalog[answer.step]
SmallestThatFits ==
  Got /\ answer.step # "machine" =>
    \A s \in Catalog[answer.step] : Fits(s) => answer.shape.cpus <= s.cpus
FirstFit ==
  Got =>
    \E i \in 1..Len(order) :
      /\ order[i] = answer.step
      /\ \A k \in 1..(i - 1) : ~CanTake(order[k])
NoRunnerOnlyWhenNothing ==
  answer = NoRunner => \A i \in 1..Len(order) : ~CanTake(order[i])
EveryJobAnswered == <>(answer # Picking)
=============================================================================
