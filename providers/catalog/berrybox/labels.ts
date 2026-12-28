// berrybox-4vcpu-ubuntu-2404, berrybox-memory-2vcpu-ubuntu-2404, berrybox-ubuntu-latest (2 vCPU).
import { type Labels, vcpusIn } from "../types.ts";

export default {
  rate: (label) => ({
    rate: label.includes("-memory-") ? "memory" : "linux",
    vcpus: vcpusIn(label, /-(\d+)vcpu-/, 2),
  }),
} satisfies Labels;
