// bead-small, bead (medium), bead-large, bead-xlarge, or any of them started from a prepared
// snapshot (bead-small-snapshot-ci-compiler), which runs on the size before -snapshot-.
// https://docs.bead.run/use-cases/ci-cd
import type { Labels } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

const sizes: Record<string, { vcpus: number; memoryGb: number }> = runners.sizes;

const size = (label: string) => {
  const name = label.replace(/-snapshot-.+$/, "");
  return Object.hasOwn(sizes, name) ? sizes[name]! : null;
};

export default {
  rate(label) {
    const found = size(label);
    return found ? { rate: "linux", vcpus: found.vcpus } : null;
  },
  size,
} satisfies Labels;
