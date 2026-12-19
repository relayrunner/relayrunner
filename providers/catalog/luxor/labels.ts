// luxor-ubuntu-medium-4c-8g (or the older tenki-standard-medium-4c-8g) says its vCPUs and memory;
// luxor-macos-26-half names one of the two macOS sizes, Half and Full, priced per runner. The older
// mini, small and medium macOS labels run as Half, large and xlarge as Full.
// https://luxor.ai/docs/runners/sizes
import { type Labels, platformOf, type RunnerSize } from "../types.ts";

const MACOS = {
  "macos-half": { vcpus: 9, memoryGb: 19 },
  "macos-full": { vcpus: 18, memoryGb: 38 },
} as const satisfies Record<string, RunnerSize>;

const MACOS_LABELS: Partial<Record<string, keyof typeof MACOS>> = {
  half: "macos-half",
  mini: "macos-half",
  small: "macos-half",
  medium: "macos-half",
  full: "macos-full",
  large: "macos-full",
  xlarge: "macos-full",
};

function macos(label: string): keyof typeof MACOS | null {
  const match = /^(?:luxor|tenki)-macos-(?:[\d.]+|latest)-([a-z]+)$/.exec(label);
  return match ? (MACOS_LABELS[match[1]!] ?? null) : null;
}

function size(label: string): RunnerSize | null {
  const linux = /-(\d+)c-(\d+)g$/.exec(label);
  if (linux) return { vcpus: Number(linux[1]), memoryGb: Number(linux[2]) };
  const mac = macos(label);
  return mac ? MACOS[mac] : null;
}

export default {
  rate(label) {
    const mac = macos(label);
    if (mac) return { rate: mac, vcpus: MACOS[mac].vcpus };
    const found = size(label);
    return found && platformOf(label) === "linux" ? { rate: "linux", vcpus: found.vcpus } : null;
  },
  size,
} satisfies Labels;
