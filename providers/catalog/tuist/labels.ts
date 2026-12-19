// tuist-linux and tuist-macos, the profiles every Tuist account starts with. A profile the account
// made (tuist-<name>) can be any size, so its label doesn't say.
import type { Labels } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

const size = (label: string) =>
  Object.hasOwn(runners.sizes, label) ? runners.sizes[label as keyof typeof runners.sizes] : null;

export default {
  rate(label) {
    const found = size(label);
    return found ? { rate: label, vcpus: found.vcpus } : null;
  },
  size,
} satisfies Labels;
