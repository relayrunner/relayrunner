// nscloud-ubuntu-24.04-amd64-4x16, nscloud-ubuntu-24.04-arm64-8x32,
// nscloud-macos-sequoia-arm64-6x14: a shape, vCPUs x GB. Namespace prices a shape per unit minute,
// so `vcpus` in its rate is the shape's units. A runner profile (namespace-profile-<name>) doesn't
// say its shape: only a workspace's connection to Namespace can tell.
import { type Labels, labelPlatform, platformOf } from "../types.ts";

/** A runner's platform and size, as a Namespace label or profile gives it. */
export interface NamespaceShape {
  platform: ReturnType<typeof platformOf>;
  vcpus: number;
  memoryGb: number;
}

// Shapes Namespace prices off its formula, in unit minutes a minute before the platform's
// multiplier. https://namespace.so/pricing#shape-unit-minutes
const UNITS: Partial<Record<string, number>> = {
  "linux-64x128": 80,
  "linux-64x256": 160,
  "linux-64x512": 320,
  "arm-64x128": 80,
  "arm-64x256": 160,
  "arm-64x512": 320,
  "macos-6x28": 7.5,
  "macos-12x56": 18,
  "macos-16x56": 20,
};

/**
 * Unit minutes a minute of a Namespace shape uses, before the platform's multiplier: the larger
 * of its vCPUs and half its memory in GB. macOS counts vCPUs only, and a few shapes have their
 * own number.
 */
export function namespaceUnits({ platform, vcpus, memoryGb }: NamespaceShape) {
  const listed = UNITS[`${platform}-${vcpus}x${memoryGb}`];
  if (listed !== undefined) return listed;
  return platform === "macos" ? vcpus : Math.max(vcpus, memoryGb / 2);
}

/** A Namespace runner profile's label, which doesn't say the runner's size. */
export const isNamespaceProfile = (label: string) =>
  label.toLowerCase().startsWith("namespace-profile-");

function shape(label: string): NamespaceShape | null {
  const match = /^nscloud-.*-(\d+)x(\d+)$/.exec(label);
  if (!match) return null;
  return { platform: platformOf(label), vcpus: Number(match[1]), memoryGb: Number(match[2]) };
}

export default {
  rate(label) {
    const found = shape(label);
    return found ? { rate: found.platform, vcpus: namespaceUnits(found) } : null;
  },
  size(label) {
    const match = /-(\d+)x(\d+)$/.exec(label);
    return match ? { vcpus: Number(match[1]), memoryGb: Number(match[2]) } : null;
  },
  platform: (label) => (isNamespaceProfile(label) ? null : labelPlatform(label)),
} satisfies Labels;
