// quietrobot[-full][-class][-<n>cpu][-disk<n>gb], such as quietrobot-4cpu,
// quietrobot-performance-8cpu, quietrobot-full-4cpu or quietrobot-ultra. No class is Eco. Neither
// the image nor the disk changes the price. A label with no size is the connection's default,
// 2 vCPU until an admin picks another. https://www.quietrobot.ai/docs/sandboxes/github-runners#sizes
import type { Labels, RunnerSize } from "../types.ts";

const LABEL =
  /^quietrobot(?:-full|-26\.04)?(?:-(eco|standard|performance|kvm|highmem|ultra))?(?:-(\d+)cpu)?(?:-disk(?:16|32)gb)?$/;

// Each class's sizes: vCPUs → GB of memory.
const ECO = { 2: 8, 4: 16, 8: 16 };
const PERFORMANCE = { 2: 8, 4: 16, 8: 32 };
const CLASSES: Record<string, { rate: string | null; sizes: Record<number, number> }> = {
  eco: { rate: "eco", sizes: ECO },
  // Eco's old name.
  standard: { rate: "eco", sizes: ECO },
  performance: { rate: "performance", sizes: PERFORMANCE },
  // Performance machines with /dev/kvm, at Performance's price.
  kvm: { rate: "performance", sizes: PERFORMANCE },
  // Performance machines with twice the memory. Quiet Robot lists no price for them.
  highmem: { rate: null, sizes: { 2: 16, 4: 32 } },
  ultra: { rate: "ultra", sizes: { 4: 16 } },
};

function parse(label: string): (RunnerSize & { rate: string | null }) | null {
  const match = LABEL.exec(label);
  if (!match) return null;
  const name = match[1] ?? "eco";
  const { rate, sizes } = CLASSES[name]!;
  const vcpus = match[2] ? Number(match[2]) : name === "ultra" ? 4 : 2;
  const memoryGb = sizes[vcpus];
  return memoryGb ? { rate: rate && `${rate}-${vcpus}cpu`, vcpus, memoryGb } : null;
}

export default {
  rate(label) {
    const found = parse(label);
    return found?.rate ? { rate: found.rate, vcpus: found.vcpus } : null;
  },
  size(label) {
    const found = parse(label);
    return found && { vcpus: found.vcpus, memoryGb: found.memoryGb };
  },
} satisfies Labels;
