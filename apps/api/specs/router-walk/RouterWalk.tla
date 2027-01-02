----------------------------- MODULE RouterWalk -----------------------------
(***************************************************************************)
(* Current decideRoute walk, from docs/specs/runner-pick.md R2-R8.         *)
(* Adapted from the November router-walk model. Last resort follows        *)
(* lastResort: unhealthy, then no_access. Busy providers wait after the    *)
(* walk. See docs/specs/conflicts.md.                                      *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    BuggyFallback,
    FailWhenUnhealthyOnly

Keys        == {"machine", "github", "blacksmith", "boat"}
Hosted      == {"blacksmith", "boat"}
SkipsPublic == {"boat"}

Orders == { s \in UNION { [1..n -> Keys] : n \in 1..Cardinality(Keys) } :
              \A a, b \in DOMAIN s : a # b => s[a] # s[b] }

VARIABLES
    order, cfg, private,
    i, skipped, why, result, via, machineOpen

vars == <<order, cfg, private, i, skipped, why, result, via, machineOpen>>

Reasons == {"-", "not_configured", "public_repo", "machine_full", "no_machine",
            "machine_unhealthy", "limit", "no_access", "unhealthy", "busy", "chosen"}

TypeOK ==
    /\ order \in Orders
    /\ cfg \subseteq Keys
    /\ private \in BOOLEAN
    /\ why \in [Keys -> Reasons]
    /\ result \in Keys \cup {"walking", "nothing"}
    /\ via \in {"", "pick", "wait", "fallback"}
    /\ machineOpen \in BOOLEAN

Init ==
    /\ order \in Orders
    /\ cfg \in SUBSET Keys
    /\ private \in BOOLEAN
    /\ i = 1
    /\ skipped = <<>>
    /\ why = [k \in Keys |-> "-"]
    /\ result = "walking"
    /\ via = ""
    /\ machineOpen = FALSE

Skip(k, r) ==
    /\ skipped' = Append(skipped, [key |-> k, reason |-> r])
    /\ why' = [why EXCEPT ![k] = r]
    /\ i' = i + 1
    /\ UNCHANGED <<order, cfg, private, result, via, machineOpen>>

Choose(k) ==
    /\ result' = k
    /\ via' = "pick"
    /\ why' = [why EXCEPT ![k] = "chosen"]
    /\ UNCHANGED <<order, cfg, private, i, skipped, machineOpen>>

Walk ==
    /\ result = "walking"
    /\ i <= Len(order)
    /\ LET k == order[i] IN
        IF k \notin cfg THEN Skip(k, "not_configured")
        ELSE IF k = "machine" THEN
            IF ~private THEN Skip(k, "public_repo")
            ELSE \E pick \in {"route", "full", "none", "unhealthy"} :
                    IF pick = "route" THEN Choose(k)
                    ELSE Skip(k, IF pick = "full" THEN "machine_full"
                                 ELSE IF pick = "unhealthy" THEN "machine_unhealthy"
                                 ELSE "no_machine")
        ELSE IF k = "github" THEN
            \E ans \in {"ok", "limit", "busy"} :
                IF ans = "ok" THEN Choose(k) ELSE Skip(k, ans)
        ELSE
            IF ~private /\ k \in SkipsPublic THEN Skip(k, "public_repo")
            ELSE \E ans \in {"ok", "limit", "no_access", "unhealthy", "busy"} :
                IF ans = "ok" THEN Choose(k) ELSE Skip(k, ans)

Min(S) == CHOOSE x \in S : \A y \in S : x <= y
At(r) == { j \in 1..Len(skipped) : skipped[j].reason = r }

Finish ==
    /\ result = "walking"
    /\ i > Len(order)
    /\ \E open \in BOOLEAN :
        /\ machineOpen' = open
        /\ LET busy == At("busy")
               unhealthy == At("unhealthy") \cup At("machine_unhealthy")
               access == At("no_access")
               limits == IF BuggyFallback THEN At("limit") ELSE {}
               last == IF FailWhenUnhealthyOnly THEN access \cup limits
                       ELSE IF unhealthy # {} THEN unhealthy
                       ELSE IF access # {} THEN access
                       ELSE limits
           IN IF busy # {}
                THEN /\ result' = skipped[Min(busy)].key
                     /\ via' = "wait"
                     /\ skipped' = SubSeq(skipped, 1, Min(busy) - 1)
                     /\ UNCHANGED why
              ELSE IF last # {}
                THEN /\ LET at == Min(last)
                            key == skipped[at].key
                        IN IF key = "machine"
                             THEN IF open
                                    THEN /\ result' = "machine"
                                         /\ via' = "fallback"
                                         /\ skipped' = SubSeq(skipped, 1, at - 1)
                                         /\ why' = [why EXCEPT !["machine"] = "chosen"]
                                    ELSE IF At("unhealthy") # {}
                                      THEN /\ result' = skipped[Min(At("unhealthy"))].key
                                           /\ via' = "fallback"
                                           /\ skipped' = SubSeq(skipped, 1, Min(At("unhealthy")) - 1)
                                           /\ UNCHANGED why
                                      ELSE IF ~FailWhenUnhealthyOnly /\ At("no_access") # {}
                                        THEN /\ result' = skipped[Min(At("no_access"))].key
                                             /\ via' = "fallback"
                                             /\ skipped' = SubSeq(skipped, 1, Min(At("no_access")) - 1)
                                             /\ UNCHANGED why
                                        ELSE /\ result' = "nothing"
                                             /\ UNCHANGED <<via, skipped, why>>
                             ELSE /\ result' = key
                                  /\ via' = "fallback"
                                  /\ skipped' = SubSeq(skipped, 1, at - 1)
                                  /\ UNCHANGED why
              ELSE /\ result' = "nothing"
                   /\ UNCHANGED <<via, skipped, why>>
    /\ UNCHANGED <<order, cfg, private, i>>

Next == Walk \/ Finish
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

Done   == result # "walking"
Picked == Done /\ result # "nothing"
PosOf(k) == CHOOSE j \in DOMAIN order : order[j] = k
InOrder(k) == \E j \in DOMAIN order : order[j] = k

OnlyOrderedAndConfigured == Picked => (InOrder(result) /\ result \in cfg)
PublicRepoSafe == (Picked /\ ~private) => result \notin ({"machine"} \cup SkipsPublic)
RespectsLimits == Picked => why[result] # "limit"
FirstFit ==
    (Picked /\ via = "pick") =>
        /\ \A j \in 1..(PosOf(result) - 1) : why[order[j]] \notin {"-", "chosen"}
        /\ Len(skipped) = PosOf(result) - 1
LastResortOnlyWhenStuck ==
    (Picked /\ via = "fallback") =>
        /\ \A j \in DOMAIN order : why[order[j]] # "-"
        /\ why[result] \in {"unhealthy", "machine_unhealthy", "no_access", "chosen"}
LastResortWhenUnhealthy ==
    result = "nothing" => \A k \in Hosted : ~(k \in cfg /\ why[k] = "unhealthy")
FailOnlyWhenNothingFits ==
    result = "nothing" =>
        /\ \A j \in DOMAIN order :
             why[order[j]] \notin {"-", "chosen", "busy"}
        /\ \/ FailWhenUnhealthyOnly
           \/ /\ \A k \in Hosted : why[k] \notin {"unhealthy", "no_access"}
              /\ ~(why["machine"] = "machine_unhealthy" /\ machineOpen)
AlwaysDecides == <>Done
=============================================================================
