// jog, jog-8vcpu, jog-max, jog-max-8vcpu: Jog, or the faster Jog Max, at one of its sizes. A bare
// `jog` or `jog-max` is 2 vCPU, and every size has 4 GB a vCPU. https://usejog.com/docs/runners/
import type { Labels } from "../types.ts";

const SIZES = [2, 4, 8, 16, 32];

function rate(label: string) {
  const match = /^(jog(?:-max)?)(?:-(\d+)vcpu)?$/.exec(label);
  if (!match) return null;
  const vcpus = Number(match[2] ?? 2);
  return SIZES.includes(vcpus) ? { rate: `${match[1]}-${vcpus}vcpu`, vcpus } : null;
}

export default {
  rate,
  size(label) {
    const vcpus = rate(label)?.vcpus;
    return vcpus ? { vcpus, memoryGb: vcpus * 4 } : null;
  },
} satisfies Labels;
