// The price book reports price jobs with: the base list in @relayrunner/providers plus the rows
// operators record in provider_price, so a price change shows up without a deploy.
import {
  BASE_BOOK,
  BASE_PRICES,
  type PriceBook,
  priceBook,
  type PricedProvider,
  isNamespaceProfile,
  withRunnerShapes,
} from "@relayrunner/providers";
import { and, eq } from "drizzle-orm";
import { cachedRead } from "../../d1-cache.ts";
import { type Db, isMissingTable, schema } from "../../db/index.ts";

const priceBookCache = cachedRead("book prices", readPriceBook, () => BASE_BOOK);

/** The base prices with the rows operators recorded on top, read from D1 now. */
export async function readPriceBook(db: Db): Promise<PriceBook> {
  const recorded = await db.select().from(schema.providerPrice);
  // priceBook drops rows for rates it doesn't know.
  return priceBook([
    ...BASE_PRICES,
    ...recorded.map((row) => ({ ...row, provider: row.provider as PricedProvider })),
  ]);
}

/** readPriceBook, cached per isolate; the base list alone if D1 can't be read (d1-cache.ts). */
export const loadPriceBook = priceBookCache.load;

/** Drops this isolate's cached book, after a book price is added or removed. */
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
