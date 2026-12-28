// lizard-small-ubuntu-2404, -medium, -large, -big: the size, then the image. https://lizard.build/ci
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes);
