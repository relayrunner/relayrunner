/**
 * The Provider page: what a runner provider's own workspace (provider_workspace, linked by an
 * operator) sees and changes about its listing. Any member can look; owners and admins change the
 * listing text and links, set the price file and run the price check for it, and can hide the
 * listing. Going live, labels and featuring stay with operators (routes/admin-providers.ts). Every
 * change shows in the workspace's Activity.
 */
import { AppError } from "@relayrunner/errors";
import type { CatalogProvider } from "@relayrunner/providers/catalog";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../app.ts";
import { recordChange } from "../auth/changes.ts";
import { requireManager } from "../auth/roles.ts";
import { schema } from "../db/index.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { checkPrices } from "../providers/price-check.ts";
import { readCatalog } from "../providers/provider-catalog.ts";
import {
  fieldsOf,
  linkedProvider,
  optionalText,
  saveProvider,
  url,
} from "../providers/provider-listing.ts";

// How soon after the last check Check now can run again.
const CHECK_AGAIN_MS = 60_000;

const ListingBody = z.object({
  summary: z.string().trim().min(1).max(200),
  setup: optionalText(500),
  dashboardUrl: url,
  docsUrl: url,
  logoUrl: url,
  priceUrl: url,
});

/** The provider the request's workspace speaks for, read fresh. */
async function ownProvider(c: Context<AppEnv>): Promise<CatalogProvider> {
  const id = await linkedProvider(c.var.db, c.var.workspace.id);
  const provider = id && (await readCatalog(c.var.db)).find((p) => p.id === id);
  if (!provider) throw new AppError("PROVIDER_NOT_LINKED");
  return provider;
}

/** What the page shows: the listing, the price file's last check, and prices waiting for review. */
async function view(c: Context<AppEnv>, provider: CatalogProvider) {
  const { db } = c.var;
  const finding = schema.priceFinding;
  const [[check], waiting] = await Promise.all([
    db
      .select({ checkedAt: schema.priceCheck.checkedAt, error: schema.priceCheck.error })
      .from(schema.priceCheck)
      .where(eq(schema.priceCheck.provider, provider.id)),
    db
      .select({ rate: finding.rate, usd: finding.usd, from: finding.from })
      .from(finding)
      .where(and(eq(finding.provider, provider.id), isNull(finding.dismissedAt)))
      .orderBy(asc(finding.rate), asc(finding.from)),
  ]);
  return { provider, check: check ?? null, waiting };
}

export const providerAccountRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace)
  .get("/", async (c) => c.json(await view(c, await ownProvider(c))))
  .use("*", requireManager)
  .put("/", async (c) => {
    const parsed = ListingBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const provider = await ownProvider(c);
    const before = fieldsOf(provider);
    const after = { ...before, ...parsed.data };
    const priceFile = before.priceUrl !== after.priceUrl;
    const listing = (["summary", "setup", "dashboardUrl", "docsUrl", "logoUrl"] as const).some(
      (key) => before[key] !== after[key],
    );
    if (!listing && !priceFile) return c.json(await view(c, provider));
    await saveProvider(c.var.db, provider.id, after, c.var.user!.email);
    await Promise.all([
      listing && changed(c, provider.id, "listing"),
      priceFile && changed(c, provider.id, after.priceUrl ? "price_file" : "price_file_removed"),
    ]);
    return c.json(await view(c, await ownProvider(c)));
  })
  // Takes the listing off the Providers page. Putting it back is an operator's call.
  .post("/hide", async (c) => {
    const provider = await ownProvider(c);
    if (provider.status === "live") {
      await saveProvider(
        c.var.db,
        provider.id,
        { ...fieldsOf(provider), status: "hidden" },
        c.var.user!.email,
      );
      await changed(c, provider.id, "hidden");
    }
    return c.json(await view(c, await ownProvider(c)));
  })
  // Runs the price check for this provider now, at most once a minute.
  .post("/check", async (c) => {
    const provider = await ownProvider(c);
    const [last] = await c.var.db
      .select({ checkedAt: schema.priceCheck.checkedAt })
      .from(schema.priceCheck)
      .where(eq(schema.priceCheck.provider, provider.id));
    if (last && Date.now() - last.checkedAt.getTime() < CHECK_AGAIN_MS) {
      throw new AppError("RATE_LIMITED", { retryAfter: 60 });
    }
    await checkPrices(c.env, new Date(), fetch, provider.id);
    return c.json(await view(c, provider));
  });

function changed(
  c: Context<AppEnv>,
  provider: string,
  change: "listing" | "price_file" | "price_file_removed" | "hidden",
) {
  return recordChange(c, c.var.workspace.id, {
    type: "settings.provider_listing",
    data: { provider, change },
  });
}
