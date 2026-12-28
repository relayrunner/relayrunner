// heaven-4vcpu-ubuntu-2404, 2 GiB a vCPU. 16 vCPU was the old pool service's only.
// https://heaven.dev/docs/spending
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes);
