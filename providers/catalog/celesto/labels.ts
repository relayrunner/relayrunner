// celesto, celesto-small, celesto-memory…: a size name, and a bare `celesto` is micro.
// https://celesto.ai/docs/ci/runner-sizes.md
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes, (label) =>
  label === "celesto" ? "celesto-micro" : label.split("-").slice(0, 2).join("-"),
);
