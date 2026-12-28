// The CI runners' Cost table: size, price a minute, CPU, RAM. Each size has its own rate.
// (pricing.md prices sandboxes, which cost less an hour than CI runners.)
import { dollars, found, type PricePage, runnerIs, tableRow } from "../types.ts";

export default {
  url: "https://docs.boat.dev/ci.md",
  page: "https://docs.boat.dev/ci",
  parse(md) {
    const at = md.indexOf("## Cost");
    if (at < 0) throw new Error("Cost section not found");
    const cost = md.slice(at);
    const sizes: Record<string, string> = {
      small: "boat-small",
      default: "boat",
      large: "boat-large",
      xlarge: "boat-xlarge",
    };
    return Object.entries(sizes).map(([size, rate]) =>
      found(rate, dollars(tableRow(cost, runnerIs(size))[1]!)),
    );
  },
} satisfies PricePage;
