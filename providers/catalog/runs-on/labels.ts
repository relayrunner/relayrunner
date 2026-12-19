// runs-on=<run id>/runner=2cpu-linux-x64. RunsOn runs in the customer's own AWS account, so it has
// no list prices; the runner= part says the size.
import type { Labels } from "../types.ts";

export default {
  rate: () => null,
  size(label) {
    const vcpus = Number(/^(\d+)cpu-/.exec(label)?.[1]) || null;
    return vcpus ? { vcpus } : null;
  },
} satisfies Labels;
