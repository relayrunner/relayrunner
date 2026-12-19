// Each price sits in an element by id: per 2 vCPU on Linux and Windows, per 6 on macOS.
import { dollars, found, type PricePage } from "../types.ts";

export default {
  url: "https://www.blacksmith.sh/pricing",
  page: "https://www.blacksmith.sh/pricing",
  parse(html) {
    const price = (id: string) => {
      const match = new RegExp(`id="${id}"[^>]*>\\s*([^<]+)`).exec(html);
      if (!match) throw new Error(`#${id} not found`);
      return dollars(match[1]!);
    };
    return [
      found("linux", price("base-price") / 2),
      found("arm", price("arm-price") / 2),
      found("windows", price("win-price") / 2),
      found("macos", price("mac-price") / 6),
    ];
  },
} satisfies PricePage;
