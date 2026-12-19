// blacksmith-4vcpu-ubuntu-2404, blacksmith-2vcpu-ubuntu-2404-arm, blacksmith-6vcpu-macos-15: the
// platform is in the image, the size before it, and a label without one is 2 vCPU.
import type { Labels } from "../types.ts";

const platform = (label: string) => {
  if (label.includes("macos")) return "macos";
  if (label.includes("windows")) return "windows";
  return label.includes("arm") ? "arm" : "linux";
};

export default {
  rate: (label) => ({
    rate: platform(label),
    vcpus: Number(/-(\d+)vcpu-/.exec(label)?.[1] ?? 2),
  }),
} satisfies Labels;
