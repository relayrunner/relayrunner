// A table per platform: label, CPUs, ..., price a minute. macOS 26 sets the macOS rate: it's the
// full 8 CPUs, where macOS 15 shows 7 at the same price.
import { found, type PricePage, priceCell, runnerIs, tableRow } from "../types.ts";

export default {
  url: "https://depot.dev/docs/github-actions/runner-types.md",
  page: "https://depot.dev/docs/github-actions/runner-types",
  parse(md) {
    const perVcpu = (rate: string, label: string) => {
      const cells = tableRow(md, runnerIs(label));
      return found(rate, priceCell(cells) / Number(cells[1]));
    };
    return [
      perVcpu("linux", "depot-ubuntu-24.04"),
      perVcpu("arm", "depot-ubuntu-24.04-arm"),
      perVcpu("windows", "depot-windows-2025"),
      perVcpu("macos", "depot-macos-26"),
    ];
  },
} satisfies PricePage;
