----------------------------- MODULE MCRunnerPick -----------------------------
EXTENDS RunnerPick

L(arch, cpus) == [os |-> "linux", arch |-> arch, cpus |-> cpus]
M(arch, cpus) == [os |-> "macos", arch |-> arch, cpus |-> cpus]

MCHosted == {"github", "blacksmith"}
MCBlockable == {"blacksmith"}
MCCatalog == [p \in MCHosted |->
  IF p = "github" THEN {L("x64", 2), L("x64", 4), L("arm64", 2), M("arm64", 4)}
  ELSE {L("x64", 4), L("x64", 8), L("x64", 16), L("arm64", 4), L("arm64", 8)}]

MCMachines == {"m1", "m2"}
MCShape == [m \in MCMachines |-> IF m = "m1" THEN L("x64", 8) ELSE M("arm64", 10)]

MCOrders == {o \in [1..3 -> {"machine"} \cup MCHosted] :
               \A i, k \in 1..3 : i # k => o[i] # o[k]}

MCJobs == [os : {"linux", "macos"}, arch : {"x64", "arm64"}, cpus : {2, 4, 8, 16}]
=============================================================================
