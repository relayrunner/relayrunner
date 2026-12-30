// What the catalog exports besides its providers (index.ts, which generate.ts writes).
export type {
  PlansManifest,
  PricesManifest,
  ProviderManifest,
  RunnersManifest,
} from "./schema/schema.ts";
export type {
  FoundPrice,
  LabelRate,
  Labels,
  PricePage,
  RunnerPlatform,
  RunnerSize,
} from "./types.ts";
export {
  dollars,
  found,
  labelPlatform,
  platformOf,
  priceCell,
  runnerIs,
  tableRow,
  vcpusIn,
} from "./types.ts";
export { isNamespaceProfile, type NamespaceShape, namespaceUnits } from "./namespace/labels.ts";
export { bookPricesOf, type CatalogBookPrice, leaseOnly, priceFileOf, ratesOf } from "./prices.ts";
