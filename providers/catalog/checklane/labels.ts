// checklane-8vcpu[-ubuntu-2404][-kvm], 4 GB a vCPU. A bare `checklane` is the org's default runner,
// 4 vCPU until an admin picks another. https://checklane.sh/docs/runners
import { type Labels, vcpusIn } from "../types.ts";

const vcpus = (label: string) => vcpusIn(label, /^checklane-(\d+)vcpu(?=-|$)/, 4);

export default {
  rate: (label) => ({ rate: "linux", vcpus: vcpus(label) }),
  size: (label) => ({ vcpus: vcpus(label), memoryGb: vcpus(label) * 4 }),
} satisfies Labels;
