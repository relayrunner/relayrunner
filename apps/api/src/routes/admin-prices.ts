/**
 * Operator admin for runner prices: each provider rate's price history, base list and recorded
 * rows together, and adding or removing recorded rows (provider_price). Needs Cloudflare Access
 * (app.ts) and an operator session (admin.ts). A change applies to reports at once, with no deploy.
 * Prices the daily check finds (price-check.ts, price_finding) wait here until an operator approves
 * one into provider_price or dismisses it.
 */
import {
  ADDED_RATE,
  dayMs,
  isDay,
  isProviderId,
  pricesAt,
  RATES,
  rateUnit,
} from "@relayrunner/providers";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { createDb, schema } from "../db/index.ts";
import { who } from "../middleware/admin.ts";
import { checkPrices, PRICE_FILE_AUTHOR } from "../providers/prices/price-check.ts";
import { forgetPriceBook, readPriceBook } from "../providers/prices/prices.ts";
import { applyHeldRead, readStoredPriceFiles } from "../providers/prices/listed-prices.ts";
import { readCatalog } from "../providers/catalog/provider-catalog.ts";
import { AppError } from "@relayrunner/errors";
import { log } from "../log.ts";
import type { AdminRate, PendingPrice, PriceCheckStatus } from "@relayrunner/api-types";

const PriceBody = z.object({
  provider: z.string(),
  rate: z.string(),
  // USD for a minute; anything near a dollar is a typo.
  usd: z.number().positive().max(1),
  from: z.string().refine(isDay),
  source: z.string().trim().max(500).optional(),
});

// A book price change, for the audit log.
function logPrice(
  c: Context<AppEnv>,
  msg: string,
  row: { provider: string; rate: string; usd: number; from: string },
) {
  const { provider, rate, usd, from } = row;
  log.info("admin.change", msg, {
    byUserId: c.var.user!.id,
    accessId: who(c.var.accessIdentity),
    provider,
    rate,
    usd,
    from,
  });
}

// Every rate a price can be recorded for: the ones in RATES, then one per provider operators added.
async function allRates(c: Context<AppEnv>) {
  const added = (await readCatalog(createDb(c.env.DB)))
    .filter((p) => !isProviderId(p.id))
    .map((p) => ({ provider: p.id, rate: ADDED_RATE, per: "runner" as const }));
  const inCode = Object.entries(RATES).flatMap(([provider, rates]) =>
    Object.entries(rates).map(([rate, per]) => ({ provider, rate, per })),
  );
  return [...inCode, ...added];
}

// Records a book price; null when the rate already has one from that day. A price a price file set
// for that day gives way: the operator's call wins over the file's.
async function recordPrice(
  c: Context<AppEnv>,
  price: { provider: string; rate: string; usd: number; from: string; source: string | null },
) {
  const createdBy = c.var.user!.email;
  const p = schema.providerPrice;
  const [row] = await createDb(c.env.DB)
    .insert(p)
    .values({ id: crypto.randomUUID(), ...price, createdBy })
    .onConflictDoUpdate({
      target: [p.provider, p.rate, p.from],
      set: { usd: price.usd, source: price.source, createdBy, createdAt: new Date() },
      setWhere: eq(p.createdBy, PRICE_FILE_AUTHOR),
    })
    .returning();
  if (!row) return null;
  forgetPriceBook();
  logPrice(c, "provider price recorded", row);
  return row;
}

// Mounted under adminRoutes, which requires an operator session.
export const adminPriceRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    // Read fresh, so the page shows what was just added.
    const db = createDb(c.env.DB);
    const [book, pendingRows, checks, priced, files] = await Promise.all([
      readPriceBook(db),
      db
        .select()
        .from(schema.priceFinding)
        .where(isNull(schema.priceFinding.dismissedAt))
        .orderBy(
          asc(schema.priceFinding.provider),
          asc(schema.priceFinding.rate),
          asc(schema.priceFinding.from),
        ),
      db.select().from(schema.priceCheck).orderBy(asc(schema.priceCheck.provider)),
      allRates(c),
      readStoredPriceFiles(db, undefined, { withCopies: true }),
    ]);
    const now = Date.now();
    const rates: AdminRate[] = priced.map(({ provider, rate, per }) => ({
      provider,
      rate,
      per,
      current: book.usd(provider, rate, now),
      rows: book.history(provider, rate).map(({ id, usd, from, source, createdBy }) => ({
        id: id ?? null,
        usd,
        from,
        source: source ?? null,
        createdBy: createdBy ?? null,
      })),
    }));
    const pending: PendingPrice[] = pendingRows.flatMap(
      ({ id, provider, rate, usd, from, source, listedPriceId }) => {
        if (listedPriceId) {
          // A listed price that held its file's read, next to the one in force for its machine.
          const file = files.get(provider);
          const current = file
            ? (pricesAt(file.prices, file.readAt, now).find((price) => price.key === rate) ?? null)
            : null;
          return [
            {
              id,
              provider,
              rate,
              per: current?.per ?? "runner",
              usd,
              from,
              source,
              current: current?.usdPerMinute ?? null,
            },
          ];
        }
        const per = rateUnit(provider, rate);
        if (!per) return [];
        return [
          {
            id,
            provider,
            rate,
            per,
            usd,
            from,
            source,
            current: book.usd(provider, rate, Math.min(dayMs(from), now)),
          },
        ];
      },
    );
    const checked: PriceCheckStatus[] = checks.map(({ provider, checkedAt, error }) => ({
      provider,
      checkedAt: checkedAt.toISOString(),
      error,
    }));
    return c.json({ rates, pending, checks: checked });
  })
  // Runs the daily price check now.
  .post("/check", async (c) => {
    log.info("admin.price_check_run", "price check run by hand", { userId: c.var.user!.id });
    await checkPrices(c.env);
    return c.json({ ok: true });
  })
  .post("/:id/approve", async (c) => {
    const db = createDb(c.env.DB);
    const finding = await db.query.priceFinding.findFirst({
      where: and(
        eq(schema.priceFinding.id, c.req.param("id")),
        isNull(schema.priceFinding.dismissedAt),
      ),
    });
    if (!finding) throw new AppError("NOT_FOUND");
    // A price that held a price file's read: approving it puts that whole read in force.
    if (finding.listedPriceId) {
      if (!(await applyHeldRead(db, finding.provider))) throw new AppError("NOT_FOUND");
      forgetPriceBook();
      log.info("admin.price_read_approved", "held price file read approved", {
        userId: c.var.user!.id,
        provider: finding.provider,
      });
      return c.json({ price: null });
    }
    const { provider, rate, usd, from, source } = finding;
    const row = await recordPrice(c, { provider, rate, usd, from, source });
    if (!row) throw new AppError("PRICE_EXISTS");
    await db.delete(schema.priceFinding).where(eq(schema.priceFinding.id, finding.id));
    return c.json({ price: row });
  })
  // Kept, so the check doesn't raise the same price again.
  .post("/:id/dismiss", async (c) => {
    const [row] = await createDb(c.env.DB)
      .update(schema.priceFinding)
      .set({ dismissedAt: new Date() })
      .where(
        and(eq(schema.priceFinding.id, c.req.param("id")), isNull(schema.priceFinding.dismissedAt)),
      )
      .returning();
    if (!row) throw new AppError("NOT_FOUND");
    logPrice(c, "price finding dismissed", row);
    return c.json({ ok: true });
  })
  .post("/", async (c) => {
    const parsed = PriceBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("PRICE_INVALID");
    const { provider, rate, usd, from, source } = parsed.data;
    const known = (await allRates(c)).some((r) => r.provider === provider && r.rate === rate);
    if (!known) throw new AppError("PRICE_INVALID");
    const row = await recordPrice(c, { provider, rate, usd, from, source: source || null });
    if (!row) throw new AppError("PRICE_EXISTS");
    return c.json({ price: row }, 201);
  })
  .delete("/:id", async (c) => {
    const [row] = await createDb(c.env.DB)
      .delete(schema.providerPrice)
      .where(eq(schema.providerPrice.id, c.req.param("id")))
      .returning();
    if (!row) throw new AppError("NOT_FOUND");
    forgetPriceBook();
    logPrice(c, "provider price removed", row);
    return c.json({ ok: true });
  });
