// monkci-ubuntu-24.04-4; monkci-ubuntu-latest is the largest, 32 vCPU.
import { type Labels, vcpusIn } from "../types.ts";

export default {
  rate: (label) => ({ rate: "linux", vcpus: vcpusIn(label, /-\d+\.\d+-(\d+)$/, 32) }),
} satisfies Labels;
