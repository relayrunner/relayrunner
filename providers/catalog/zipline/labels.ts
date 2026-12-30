// zipline-4vcpu[-ubuntu-2204|-2404|-2604], 4 GiB a vCPU. A bare `zipline` is the 2 vCPU size, and
// Ubuntu 24.04 is the default. https://zipline.fast/docs/sizes, https://zipline.fast/docs/machine
import type { Labels } from "../types.ts";

const vcpus = (label: string) => {
  const match = /^zipline(?:-(2|4|8|16|24|28|32|48|64)vcpu)?(?:-ubuntu-(?:2204|2404|2604))?$/.exec(
    label,
  );
  return match ? Number(match[1] ?? 2) : null;
};

export default {
  rate: (label) => {
    const count = vcpus(label);
    return count ? { rate: "linux", vcpus: count } : null;
  },
  size: (label) => {
    const count = vcpus(label);
    return count ? { vcpus: count, memoryGb: count * 4 } : null;
  },
} satisfies Labels;
