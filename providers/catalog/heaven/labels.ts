// heaven-small, -medium and -large: 2, 4 and 8 vCPU, 2 GiB a vCPU. Rates keep their vCPU names, which
// Heaven's price file lists and older labels (heaven-4vcpu-ubuntu-2404) carry. 16 vCPU was the old
// pool service's only.
// https://heaven.dev/docs/github-actions-runners
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

const RATES: Partial<Record<string, string>> = {
  "heaven-small": "heaven-2vcpu",
  "heaven-medium": "heaven-4vcpu",
  "heaven-large": "heaven-8vcpu",
};

export default namedSizes(
  runners.sizes,
  (label) => RATES[label] ?? label.split("-").slice(0, 2).join("-"),
);
