// runloft-ubuntu-24.04[-arm][-8cpu], runloft-windows-2025-4cpu, runloft-macos-15, runloft-2cpu. A
// label without a size is 2 vCPU. macOS is one size, 6 vCPU, priced per runner.
import { type Labels, platformOf, vcpusIn } from "../types.ts";

export default {
  rate(label) {
    if (label.includes("macos")) return { rate: "macos", vcpus: 6 };
    return { rate: platformOf(label), vcpus: vcpusIn(label, /-(\d+)cpu$/, 2) };
  },
} satisfies Labels;
