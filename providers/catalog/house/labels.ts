// house-small, house (4 vCPU), house-large, house-xlarge, with options after a slash, such as
// house-large/from=ci-base/debug. The options don't change the size or the price.
// https://docs.house.dev/ci#sizes-and-prices
import type { Labels } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

const RATES: Record<string, string> = {
  "house-small": "small",
  house: "default",
  "house-large": "large",
  "house-xlarge": "xlarge",
};
const sizes: Record<string, { vcpus: number; memoryGb: number }> = runners.sizes;

const nameOf = (label: string) => {
  const name = label.replace(/(?:\/(?:debug|from=[^/]+))+$/, "");
  return Object.hasOwn(sizes, name) ? name : null;
};

export default {
  rate(label) {
    const name = nameOf(label);
    return name ? { rate: RATES[name]!, vcpus: sizes[name]!.vcpus } : null;
  },
  size(label) {
    const name = nameOf(label);
    return name ? sizes[name]! : null;
  },
} satisfies Labels;
