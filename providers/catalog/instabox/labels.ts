// instabox-medium, instabox-macos-large…: a size name, which `-snapshot-<name>` may follow.
// https://instabox.sh/docs/use-cases/ci
import { namedSizes } from "../types.ts";
import runners from "./runners.json" with { type: "json" };

export default namedSizes(runners.sizes, (label) =>
  /^instabox-macos-large(?:-|$)/.test(label)
    ? "instabox-macos-large"
    : label.split("-").slice(0, 2).join("-"),
);
