// beam-4vcpu-ubuntu-2404, 4 GiB a vCPU. https://docs.beam.cloud/v2/vm/github-runners
import type { Labels } from "../types.ts";

const vcpus = (label: string) => {
  const match = /^beam-(2|4|8|16|32)vcpu-ubuntu-2404$/.exec(label);
  return match ? Number(match[1]) : null;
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
