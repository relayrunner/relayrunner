// flamewill-4vcpu-16gb-ubuntu-2404. FlameWill runs Linux Arm only, and its labels don't say so. Its
// sizes have 4 GB a vCPU, and the older 2vcpu-16gb and 4vcpu-32gb labels run (and are billed) as
// the size with that memory, 4 and 8 vCPU. https://flamewill.com/docs/
import type { Labels, RunnerSize } from "../types.ts";

function size(label: string): RunnerSize | null {
  const memoryGb = Number(/^flamewill-\d+vcpu-(\d+)gb/.exec(label)?.[1]);
  const vcpus = memoryGb / 4;
  return [2, 4, 8, 16].includes(vcpus) ? { vcpus, memoryGb } : null;
}

export default {
  rate(label) {
    const found = size(label);
    return found ? { rate: `flamewill-${found.vcpus}vcpu`, vcpus: found.vcpus } : null;
  },
  size,
  platform: () => "arm",
} satisfies Labels;
