// starsling-ubuntu-24.04-8; no size is 4 vCPU. GPU runners aren't priced.
import { type Labels, vcpusIn } from "../types.ts";

export default {
  rate: (label) =>
    label.includes("gpu") ? null : { rate: "linux", vcpus: vcpusIn(label, /-\d+\.\d+-(\d+)$/, 4) },
} satisfies Labels;
