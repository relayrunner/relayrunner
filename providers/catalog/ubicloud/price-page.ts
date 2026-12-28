// The rates Ubicloud bills by, one dated line each. 2-vCPU runners set the per-vCPU rate.
import { found, type FoundPrice, type PricePage } from "../types.ts";

export default {
  url: "https://raw.githubusercontent.com/ubicloud/ubicloud/main/config/billing_rates/github.yml",
  page: "https://github.com/ubicloud/ubicloud/blob/main/config/billing_rates/github.yml",
  parse(yml) {
    const families: Record<string, string> = { "standard-2": "standard", "premium-2": "premium" };
    const prices: FoundPrice[] = [];
    for (const line of yml.split("\n")) {
      if (!line.includes("GitHubRunnerMinutes")) continue;
      const fields = Object.fromEntries(
        [...line.matchAll(/(\w+): ([^,}\s]+)/g)].map((match) => [match[1], match[2]]),
      );
      if (fields.location !== "global" || fields.byoc === "true") continue;
      const rate = families[fields.resource_family ?? ""];
      const from = fields.active_from?.slice(0, 10);
      if (!rate || !from) continue;
      prices.push(found(rate, Number(fields.unit_price) / 2, from));
    }
    if (!prices.some((p) => p.rate === "standard") || !prices.some((p) => p.rate === "premium"))
      throw new Error("standard-2 or premium-2 not found");
    return prices;
  },
} satisfies PricePage;
