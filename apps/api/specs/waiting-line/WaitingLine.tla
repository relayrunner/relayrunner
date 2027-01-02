---------------------------- MODULE WaitingLine ----------------------------
(***************************************************************************)
(* Jobs waiting for a full machine, from docs/specs/waiting-line.md.       *)
(* Two overlapping drains share one line. noMachine re-reads the waiting   *)
(* entry before it writes, as current Router.noMachine does.               *)
(* DropReread is the November bug: a drain writes its listed copy back.    *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Jobs, Machines, DropReread

VARIABLES
    line,       \* jobs still waiting
    route,      \* [Jobs -> Machines \cup {"none"}]
    sent,       \* machines each job was sent to
    listed,     \* [Drains -> SUBSET Jobs] snapshot at List
    phase,      \* [Drains -> {"idle", "listed", "asked"}]
    pick        \* [Drains -> Jobs \cup {0}]

Drains == {"alarm", "claim"}
vars == <<line, route, sent, listed, phase, pick>>

TypeOK ==
    /\ line \subseteq Jobs
    /\ route \in [Jobs -> Machines \cup {"none"}]
    /\ sent \in [Jobs -> SUBSET Machines]
    /\ listed \in [Drains -> SUBSET Jobs]
    /\ phase \in [Drains -> {"idle", "listed", "asked"}]
    /\ pick \in [Drains -> Jobs \cup {0}]

Init ==
    /\ line = Jobs
    /\ route = [j \in Jobs |-> "none"]
    /\ sent = [j \in Jobs |-> {}]
    /\ listed = [d \in Drains |-> {}]
    /\ phase = [d \in Drains |-> "idle"]
    /\ pick = [d \in Drains |-> 0]

Free(m) == \A j \in Jobs : route[j] # m

Oldest(jobs) == CHOOSE j \in jobs : \A k \in jobs : j <= k

List(d) ==
    /\ phase[d] = "idle"
    /\ listed' = [listed EXCEPT ![d] = line]
    /\ phase' = [phase EXCEPT ![d] = "listed"]
    /\ UNCHANGED <<line, route, sent, pick>>

Ask(d) ==
    /\ phase[d] = "listed"
    /\ LET jobs == listed[d] \cap line IN
        /\ pick' = [pick EXCEPT ![d] = IF jobs = {} THEN 0 ELSE Oldest(jobs)]
        /\ phase' = [phase EXCEPT ![d] = "asked"]
        /\ UNCHANGED <<line, route, sent, listed>>

Reserve(d) ==
    /\ phase[d] = "asked"
    /\ pick[d] # 0
    /\ pick[d] \in line
    /\ \E m \in Machines :
        /\ Free(m)
        /\ line' = line \ {pick[d]}
        /\ route' = [route EXCEPT ![pick[d]] = m]
        /\ sent' = [sent EXCEPT ![pick[d]] = @ \cup {m}]
    /\ phase' = [phase EXCEPT ![d] = "idle"]
    /\ pick' = [pick EXCEPT ![d] = 0]
    /\ UNCHANGED listed

NoMachine(d) ==
    /\ phase[d] = "asked"
    /\ \/ pick[d] = 0
       \/ /\ pick[d] # 0
          /\ \/ pick[d] \notin line
             \/ \A m \in Machines : ~Free(m)
    /\ IF DropReread /\ pick[d] # 0 /\ pick[d] \notin line
         THEN line' = line \cup {pick[d]}
         ELSE UNCHANGED line
    /\ phase' = [phase EXCEPT ![d] = "idle"]
    /\ pick' = [pick EXCEPT ![d] = 0]
    /\ UNCHANGED <<route, sent, listed>>

Next == \E d \in Drains : List(d) \/ Ask(d) \/ Reserve(d) \/ NoMachine(d)
Spec == Init /\ [][Next]_vars

OneMachine == \A j \in Jobs : Cardinality(sent[j]) <= 1
LineOrRoute == \A j \in Jobs : ~(j \in line /\ route[j] # "none")
=============================================================================
