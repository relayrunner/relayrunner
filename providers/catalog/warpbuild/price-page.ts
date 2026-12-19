// Every runner type with its platform, vCPUs and price; the smallest of each platform sets the
// rate. "xfast" types are a separate, pricier line: Arm's smallest sets its per-vCPU rate, and each
// x64 size has its own.
import { found, type PricePage } from "../types.ts";

export default {
  url: "https://www.warpbuild.com/pricing.json",
  page: "https://www.warpbuild.com/pricing",
  parse(json) {
    const { runners } = JSON.parse(json) as {
      runners: { runner_type: string; per_minute_usd: number; platform: string; vcpu: number }[];
    };
    const smallest = (rate: string, platform: string) => {
      const runner = runners
        .filter((r) => r.platform === platform && !r.runner_type.includes("xfast") && r.vcpu > 0)
        .sort((a, b) => a.vcpu - b.vcpu)[0];
      if (!runner) throw new Error(`no ${platform} runner`);
      return found(rate, runner.per_minute_usd / runner.vcpu);
    };
    const armXfast = runners
      .filter((r) => r.platform === "linux-arm64" && r.runner_type.endsWith("-xfast"))
      .sort((a, b) => a.vcpu - b.vcpu)[0];
    if (!armXfast) throw new Error("no Arm xfast runner");
    const x64Xfast = new Map<string, number>();
    for (const runner of runners) {
      const size = /-x64-(\d+)x-xfast$/.exec(runner.runner_type)?.[1];
      if (runner.platform === "linux-x64" && size)
        x64Xfast.set(`xfast-x64-${size}x`, runner.per_minute_usd);
    }
    if (x64Xfast.size === 0) throw new Error("no x64 xfast runner");
    return [
      smallest("linux", "linux-x64"),
      smallest("arm", "linux-arm64"),
      found("xfast", armXfast.per_minute_usd / armXfast.vcpu),
      ...[...x64Xfast].map(([rate, usd]) => found(rate, usd)),
      smallest("windows", "windows"),
      smallest("macos", "macos"),
    ];
  },
} satisfies PricePage;
