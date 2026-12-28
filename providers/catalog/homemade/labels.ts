// homemade-nano, -tiny, -small, -medium, -large. nano is half a shared vCPU.
// https://docs.homemade.dev/ci-runners
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes);
