// Made-up data for Admin › Workspaces on the dev server without sign-in (VITE_AUTH_DISABLED).
import type { AdminWorkspace, RoutedJobs } from "../admin.ts";
import type { WorkspaceRange } from "../admin-workspace.ts";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const SAMPLE = [
  { name: "acme-robotics", days: 17, members: ["Ada Lovelace", "Grace Hopper"], steps: 4 },
  { name: "northwind-labs", days: 12, members: ["Linus Pauling"], steps: 4 },
  { name: "globex-data", days: 9, members: ["Hedy Lamarr", "Alan Kay", "Joan Clarke"], steps: 3 },
  { name: "initech", days: 6, members: ["Peter Gibbons"], steps: 4 },
  { name: "umbrella-ci", days: 3, members: ["Barbara Liskov"], steps: 2 },
  { name: "hooli-xyz", days: 1, members: ["Dana Scully"], steps: 1 },
];

export function sampleAdminWorkspaces(): { workspaces: AdminWorkspace[] } {
  return {
    workspaces: SAMPLE.map((w, i) => ({
      id: `ws-${i}`,
      name: w.name,
      slug: w.name,
      logo: null,
      createdAt: ago(w.days),
      members: w.members.map((name, m) => ({
        userId: `u-${i}-${m}`,
        name,
        email: `${name.split(" ")[0]!.toLowerCase()}@${w.name}.dev`,
        role: m === 0 ? "owner" : "member",
      })),
      githubAccounts: [w.name],
      internal: false,
      setup: {
        signedUpAt: ago(w.days),
        installedAt: w.steps > 1 ? ago(w.days - 0.1) : null,
        machineAt: w.steps > 2 ? ago(w.days - 0.2) : null,
        firstMachineJobAt: w.steps > 3 ? ago(w.days - 0.3) : null,
      },
    })),
  };
}

// Jobs in 30 days per sample workspace: routed, on a machine, not routed.
const MONTH: [number, number, number][] = [
  [1840, 1290, 6],
  [612, 590, 0],
  [148, 0, 3],
  [2470, 1980, 41],
  [9, 0, 0],
];
const SHARE: Record<WorkspaceRange, number> = { "24h": 0.04, "7d": 0.3, "30d": 1 };

export function sampleRoutedJobs(range: WorkspaceRange) {
  const share = SHARE[range];
  const workspaces: Record<string, RoutedJobs> = {};
  MONTH.forEach(([routed, machine, notRouted], i) => {
    if (range === "24h" && i === 4) return;
    workspaces[`ws-${i}`] = {
      routed: Math.round(routed * share),
      machine: Math.round(machine * share),
      notRouted: Math.round(notRouted * share),
    };
  });
  return { range, workspaces };
}
