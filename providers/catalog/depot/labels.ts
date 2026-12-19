// depot-ubuntu-24.04-8, depot-ubuntu-24.04-arm, depot-windows-2025-4, depot-macos-15: the size
// ends the label, and a label without one is 2 vCPU. macOS comes in one size, 8 vCPU.
import { type Labels, platformOf, vcpusIn } from "../types.ts";

export default {
  rate: (label) => ({
    rate: platformOf(label),
    vcpus: label.includes("macos") ? 8 : vcpusIn(label, /-(\d{1,2})$/, 2),
  }),
} satisfies Labels;
