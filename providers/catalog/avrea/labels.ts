// avrea-ubuntu-24.04-4-vcpu is 4 vCPU · 16 GB (4 GB a vCPU), avrea-ubuntu-latest-arm-8-vcpu-16gb
// the half-memory 8 vCPU, avrea-windows-2025-4-vcpu 4 · 16, avrea-macos-26-8-vcpu 8 · 24 (3 GB a
// vCPU). A bare avrea-ubuntu-latest is 2 vCPU · 8 GB. The half-memory sizes cost less per vCPU, so
// they have rates of their own. https://docs.avrea.com/runners/
import { type Labels, platformOf, type RunnerSize } from "../types.ts";

function runner(label: string): { rate: string; size: RunnerSize } {
  const platform = platformOf(label);
  const match = /-(\d+)-vcpu(?:-(\d+)gb)?$/.exec(label);
  const vcpus = match ? Number(match[1]) : 2;
  const memoryGb = match?.[2] ? Number(match[2]) : vcpus * (platform === "macos" ? 3 : 4);
  const half = (platform === "linux" || platform === "arm") && memoryGb < vcpus * 4;
  return { rate: half ? `${platform}-half-memory` : platform, size: { vcpus, memoryGb } };
}

export default {
  rate(label) {
    const { rate, size } = runner(label);
    return { rate, vcpus: size.vcpus };
  },
  size: (label) => runner(label).size,
} satisfies Labels;
