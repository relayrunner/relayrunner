// One table: runs-on, vCPU, memory, disk, Zipline's price a minute, GitHub's. Zipline's comes first.
import { found, type PricePage, priceCell, runnerIs, tableRow } from "../types.ts";

export default {
  url: "https://zipline.fast/docs/sizes/index.md",
  page: "https://zipline.fast/docs/sizes",
  parse(md) {
    const cells = tableRow(md, runnerIs("zipline-2vcpu"));
    return [found("linux", priceCell(cells) / Number(cells[1]))];
  },
} satisfies PricePage;
