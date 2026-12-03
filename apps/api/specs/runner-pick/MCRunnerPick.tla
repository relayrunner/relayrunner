----------------------------- MODULE MCRunnerPick -----------------------------
(* Every job shape, every order of three steps, and every mix of machines and *)
(* providers that are down.                                                    *)
EXTENDS RunnerPick

L(arch, cpus) == [os |-> "linux", arch |-> arch, cpus |-> cpus]
M(arch, cpus) == [os |-> "macos", arch |-> arch, cpus |-> cpus]

MCHosted == {"github", "blacksmith"}
MCBlockable == {"blacksmith"}
MCCatalog == [p \in MCHosted |->
  IF p = "github" THEN {L("x64", 2), L("x64", 4), L("arm64", 2), M("arm64", 4)}
  ELSE {L("x64", 4), L("x64", 8), L("x64", 16), L("arm64", 4), L("arm64", 8)}]

\* m1: an 8-CPU Linux box. m2: a 10-CPU Apple silicon Mac.
MCMachines == {"m1", "m2"}
MCShape == [m \in MCMachines |-> IF m = "m1" THEN L("x64", 8) ELSE M("arm64", 10)]

\* Every order of the three steps.
MCOrders == {o \in [1..3 -> {"machine"} \cup MCHosted] :
               \A i, k \in 1..3 : i # k => o[i] # o[k]}

MCJobs == [os : {"linux", "macos"}, arch : {"x64", "arm64"}, cpus : {2, 4, 8, 16}]
=============================================================================
