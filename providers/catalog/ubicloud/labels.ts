// ubicloud, ubicloud-standard-4, ubicloud-standard-2-arm, ubicloud-premium-8-ubuntu-2404. New
// accounts get premium x64 runners by default, even for -standard- labels, so x64 is priced at
// premium. Arm has no premium runners. GPU runners aren't priced.
// https://www.ubicloud.com/docs/about/pricing
import { type Labels, platformOf, vcpusIn } from "../types.ts";

export default {
  rate(label) {
    if (label.includes("gpu")) return null;
    return {
      rate: label.includes("premium") || !label.includes("arm") ? "premium" : "standard",
      vcpus: vcpusIn(label, /-(?:standard|premium)-(\d+)/, 2),
    };
  },
  platform: (label) => (label.includes("gpu") ? null : platformOf(label)),
} satisfies Labels;
