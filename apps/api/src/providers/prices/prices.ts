// The price book reports price jobs with: each provider's prices as the daily check stored them.
// Our copy of a provider's prices (providers/catalog/<id>/prices.json), stored for a provider with
// no version 2 file of its own, gives its rates their prices; a provider's own version 2 file prices
// its labels alone (withListedPrices). GitHub's prices are in code.
import {
  BASE_BOOK,
  BASE_PRICES,
  type PriceBook,
  priceBook,
  isNamespaceProfile,
  storedCopyBookPrices,
  withListedPrices,
  withRunnerShapes,
} from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { cachedRead } from "../../d1-cache.ts";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { readStoredPriceFiles } from "./listed-prices.ts";

const priceBookCache = cachedRead("book prices", readPriceBook, () => BASE_BOOK);

/**
 * The book from what the daily check stored, read from D1 now. A provider the check hasn't stored
 * our copy for yet (one added since it last ran) keeps the same copy as deployed (BASE_PRICES).
 */
export async function readPriceBook(db: Db): Promise<PriceBook> {
  const files = await readStoredPriceFiles(db, undefined, { withCopies: true });
  const copies = [...files].filter(([, file]) => file.source === "catalog");
  const stored = new Set(copies.map(([provider]) => provider));
  const book = priceBook([
    ...BASE_PRICES.filter((row) => !stored.has(row.provider)),
    ...copies.flatMap(([provider, file]) => storedCopyBookPrices(provider, file)),
  ]);
  const own = new Map([...files].filter(([, file]) => file.source === "provider"));
  return withListedPrices(book, own);
}

/** readPriceBook, cached per isolate; the base list alone if D1 can't be read (d1-cache.ts). */
export const loadPriceBook = priceBookCache.load;

/** Drops this isolate's cached book, after the check stores a read or an operator approves one. */
export const forgetPriceBook = priceBookCache.forget;

/** A workspace, by its id or its GitHub installation's. */
type PriceScope = { workspaceId: string } | { installationId: number };

/**
 * The price book for one workspace's reports: loadPriceBook, plus the shapes its connected
 * providers reported for labels that don't say them (provider_runner_shape), so a Namespace
 * profile's jobs are priced like a sized label's.
 */
export async function loadWorkspacePriceBook(
  db: Db,
  scope: PriceScope,
  now?: number,
): Promise<PriceBook> {
  const [book, shapes] = await Promise.all([loadPriceBook(db, now), runnerShapes(db, scope)]);
  return withRunnerShapes(book, shapes);
}

async function runnerShapes(db: Db, scope: PriceScope) {
  const shapes = schema.providerRunnerShape;
  const columns = {
    label: shapes.label,
    platform: shapes.platform,
    vcpus: shapes.vcpus,
    memoryGb: shapes.memoryGb,
  };
  try {
    const rows =
      "workspaceId" in scope
        ? await db
            .select(columns)
            .from(shapes)
            .where(and(eq(shapes.workspaceId, scope.workspaceId), eq(shapes.provider, "namespace")))
        : await db
            .select(columns)
            .from(shapes)
            .innerJoin(schema.workspace, eq(schema.workspace.id, shapes.workspaceId))
            .where(
              and(
                eq(schema.workspace.installationId, scope.installationId),
                eq(shapes.provider, "namespace"),
              ),
            );
    return new Map(rows.map(({ label, ...shape }) => [label, shape]));
  } catch (error) {
    // Before the provider_runner_shape migration has run, no label has a reported shape.
    if (!isMissingTable(error)) throw error;
    return new Map();
  }
}

/**
 * The book a finished job is priced with: the workspace's when a label needs a reported shape (a
 * Namespace profile), otherwise the shared one, so most jobs don't read provider_runner_shape.
 */
export function loadJobPriceBook(db: Db, workspaceId: string | null, labels: string[]) {
  return workspaceId && labels.some(isNamespaceProfile)
    ? loadWorkspacePriceBook(db, { workspaceId })
    : loadPriceBook(db);
}
