import type { Machine } from "./machines.ts";

/** Below this, a machine's disk is close enough to full that a big build can fail on it. */
export const LOW_DISK_MB = 5 * 1024;

/** Free disk in GB, rounded down to one decimal, when an online machine is running low; else null. */
export function lowDisk(machine: Machine): number | null {
  const disk = machine.status?.online ? machine.status.disk : undefined;
  return disk && disk.freeMb < LOW_DISK_MB ? Math.floor((disk.freeMb / 1024) * 10) / 10 : null;
}
