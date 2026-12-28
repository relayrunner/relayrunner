// warp-ubuntu-latest-x64-4x, warp-ubuntu-2404-arm64-2x-spot, warp-macos-15-arm64-6x, and the faster
// "xfast" line: warp-ubuntu-2604-arm64-6x-xfast (Arm, per vCPU) and warp-ubuntu-latest-x64-4x-xfast
// (x64, per runner, with more vCPUs than its size says).
import { type Labels, platformOf, vcpusIn } from "../types.ts";

// x64 xfast runners' vCPUs, by the size in the label.
const XFAST_X64: Partial<Record<string, number>> = { 2: 4, 4: 8, 8: 16, 16: 26 };

export default {
  rate(label) {
    const size = vcpusIn(label, /-(\d+)x(?=-|$)/, 2);
    if (!label.endsWith("-xfast")) return { rate: platformOf(label), vcpus: size };
    if (!label.includes("x64")) return { rate: "xfast", vcpus: size };
    const vcpus = XFAST_X64[size];
    return vcpus ? { rate: `xfast-x64-${size}x`, vcpus } : null;
  },
} satisfies Labels;
