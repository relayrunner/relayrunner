// boat-small, boat, boat-large, boat-xlarge, each optionally followed by /options. boat-small is
// 2 vCPU · 4 GB, and each size up doubles both. https://docs.boat.dev/machines
import type { Labels } from "../types.ts";

const VCPUS: Partial<Record<string, number>> = {
  "boat-small": 2,
  boat: 4,
  "boat-large": 8,
  "boat-xlarge": 16,
};

const size = (label: string) => label.split("/")[0]!;

export default {
  rate(label) {
    const vcpus = VCPUS[size(label)];
    return vcpus ? { rate: size(label), vcpus } : null;
  },
  size(label) {
    const vcpus = VCPUS[size(label)];
    return vcpus ? { vcpus, memoryGb: vcpus * 2 } : null;
  },
} satisfies Labels;
