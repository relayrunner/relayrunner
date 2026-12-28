// latchkey-small, -medium, -large, -xlarge. https://latchkey.dev/pricing
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes);
