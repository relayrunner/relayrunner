/**
 * The Provider page: what a runner provider's own workspace (provider_workspace, linked by an
 * operator) sees and changes about its listing. Any member can look; owners and admins change the
 * listing text and links, set the price file and run the price check for it, and can hide the
 * listing. Going live, labels and featuring stay with operators (routes/admin-providers.ts). Every
 * change shows in the workspace's Activity.
 *
 * Operators run the same pages for any provider, linked to a workspace or not, at
 * /api/admin/provider-account/:provider (behind Access and an operator session, routes/admin.ts).
 * Their changes show in the linked workspace's Activity when there is one, and in the audit log.
 */
import { AppError } from "@relayrunner/errors";
import { type CatalogProvider, FIXED_STATUS } from "@relayrunner/providers/catalog";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../app.ts";
import { recordChange } from "../../auth/changes.ts";
import { requireManager } from "../../auth/roles.ts";
import { type Db, schema } from "../../db/index.ts";
import { requireUser } from "../../middleware/session.ts";
import { requireWorkspace } from "../../middleware/workspace.ts";
import { audit } from "../../middleware/admin.ts";
import { checkPrices } from "../prices/price-check.ts";
import {
  readProviderApiSettings,
  saveProviderApiSettings,
} from "../connections/provider-api-config.ts";
import { computeKind } from "../compute/adapters.ts";
import { normalizeBaseUrl } from "../compute/provider-api.ts";
import { readPriceBook } from "../prices/prices.ts";
import { providerPrices, readStoredPriceFiles } from "../prices/listed-prices.ts";
import { readCatalog } from "../catalog/provider-catalog.ts";
import {
  ComplianceBody,
  fieldsOf,
  linkedProvider,
  optionalText,
  providerWorkspaces,
  saveProvider,
  url,
} from "../catalog/provider-listing.ts";

// How RelayRunner calls the provider: the key the provider issued it and, for a Provider API
// provider, the base URL. A blank key keeps the saved one.
const ApiBody = z.object({
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(500).optional(),
});

/** What the console's API page shows: what's saved, and whether it needs a base URL. */
const apiSettings = async (db: Db, provider: string) => ({
  ...(await readProviderApiSettings(db, provider)),
  kind: computeKind(provider),
});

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

// The fields that make up the listing, apart from the price file.
const LISTING_KEYS = ListingBody.omit({ priceUrl: true }).keyof().options;

/** The provider the request's workspace speaks for, read fresh. */
async function ownProvider(c: Context<AppEnv>): Promise<CatalogProvider> {
  const [id, catalog] = await Promise.all([
    linkedProvider(c.var.db, c.var.workspace.id),
    readCatalog(c.var.db),
  ]);
  const provider = id && catalog.find((p) => p.id === id);
  if (!provider) throw new AppError("PROVIDER_NOT_LINKED");
  return provider;
}

/**
 * Whose console a request is for: the provider, and the workspace whose Activity shows its changes
 * (null for one no workspace speaks for).
 */
type Console = { provider: CatalogProvider; workspaceId: string | null };

/** The provider the request's workspace speaks for. */
const own = async (c: Context<AppEnv>): Promise<Console> => ({
  provider: await ownProvider(c),
  workspaceId: c.var.workspace.id,
});

/** The provider an operator named in the path, and the workspace linked to it, if any. */
async function named(c: Context<AppEnv>): Promise<Console> {
  const id = c.req.param("provider");
  const [catalog, links] = await Promise.all([readCatalog(c.var.db), providerWorkspaces(c.var.db)]);
  const provider = catalog.find((p) => p.id === id && !FIXED_STATUS.has(p.id));
  if (!provider) throw new AppError("NOT_FOUND");
  return { provider, workspaceId: links[provider.id]?.id ?? null };
}

/** The provider as just saved. */
async function reread(c: Context<AppEnv>, id: string) {
  return (await readCatalog(c.var.db)).find((p) => p.id === id)!;
}

/**
 * What the pages show: the listing, the price file's last check, its prices with their history
 * (read fresh, so a check's changes show at once), and prices waiting for review.
 */
async function view(c: Context<AppEnv>, provider: CatalogProvider) {
  const { db } = c.var;
  const finding = schema.priceFinding;
  const [[check], waiting, book, files] = await Promise.all([
    db
      .select({ checkedAt: schema.priceCheck.checkedAt, error: schema.priceCheck.error })
      .from(schema.priceCheck)
      .where(eq(schema.priceCheck.provider, provider.id)),
    db
      .select({ rate: finding.rate, usd: finding.usd, from: finding.from })
      .from(finding)
      .where(and(eq(finding.provider, provider.id), isNull(finding.dismissedAt)))
      .orderBy(asc(finding.rate), asc(finding.from)),
    readPriceBook(db),
    readStoredPriceFiles(db, provider.id),
  ]);
  return {
    provider,
    check: check ?? null,
    prices: providerPrices(book, files, provider.id),
    waiting,
  };
}

/**
 * The console's reads and changes for the provider `resolve` picks. Run after the caller's own
 * checks, which decide who may change it.
 */
function consoleRoutes(resolve: (c: Context<AppEnv>) => Promise<Console>) {
  return (
    new Hono<AppEnv>()
      .put("/", async (c) => {
        const parsed = ListingBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) throw new AppError("PROVIDER_INVALID");
        const target = await resolve(c);
        const { provider } = target;
        const before = fieldsOf(provider);
        const after = { ...before, ...parsed.data };
        const priceFile = before.priceUrl !== after.priceUrl;
        const listing = LISTING_KEYS.some((key) => before[key] !== after[key]);
        if (!listing && !priceFile) return c.json(await view(c, provider));
        await saveProvider(c.var.db, provider.id, after, c.var.user!.email);
        await Promise.all([
          // The last check read another file, or the page we read for this provider.
          priceFile &&
            c.var.db.delete(schema.priceCheck).where(eq(schema.priceCheck.provider, provider.id)),
          listing && changed(c, target, "listing"),
          priceFile && changed(c, target, after.priceUrl ? "price_file" : "price_file_removed"),
        ]);
        // Read the new file (or our copy, without one) now, so its prices are in force at once
        // rather than at the next daily check.
        if (priceFile) await checkPrices(c.env, new Date(), fetch, provider.id);
        return c.json(await view(c, await reread(c, provider.id)));
      })
      // Its policy links, data retention, SOC 2 status and subprocessors.
      .put("/compliance", async (c) => {
        const parsed = ComplianceBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) throw new AppError("PROVIDER_INVALID");
        const target = await resolve(c);
        const { provider } = target;
        const before = fieldsOf(provider);
        const compliance = parsed.data;
        const keys = Object.keys(compliance) as (keyof typeof compliance)[];
        if (keys.every((key) => before.compliance[key] === compliance[key])) {
          return c.json(await view(c, provider));
        }
        await saveProvider(c.var.db, provider.id, { ...before, compliance }, c.var.user!.email);
        await changed(c, target, "compliance");
        return c.json(await view(c, await reread(c, provider.id)));
      })
      // Takes the listing off the Providers page. Putting it back is an operator's call, in Admin ›
      // Providers.
      .post("/hide", async (c) => {
        const target = await resolve(c);
        const { provider } = target;
        if (provider.status === "live") {
          await saveProvider(
            c.var.db,
            provider.id,
            { ...fieldsOf(provider), status: "hidden" },
            c.var.user!.email,
          );
          await changed(c, target, "hidden");
        }
        return c.json(await view(c, await reread(c, provider.id)));
      })
      // How RelayRunner calls the provider (src/providers/compute/). The key never comes back.
      .get("/api", async (c) => {
        const { provider } = await resolve(c);
        return c.json(await apiSettings(c.var.db, provider.id));
      })
      .put("/api", async (c) => {
        const parsed = ApiBody.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) throw new AppError("PROVIDER_INVALID");
        const target = await resolve(c);
        const { provider } = target;
        // A provider with its own adapter only saves a key, so any base URL sent is ignored.
        const kind = computeKind(provider.id);
        const baseUrl =
          kind === "api" ? (normalizeBaseUrl(parsed.data.baseUrl ?? "") ?? null) : undefined;
        if (baseUrl === null) throw new AppError("PROVIDER_INVALID");
        // The first save needs a key; later ones may keep the saved key.
        if (!parsed.data.apiKey?.trim()) {
          const { keyHint } = await readProviderApiSettings(c.var.db, provider.id);
          if (!keyHint) throw new AppError("PROVIDER_INVALID");
        }
        const saved = await saveProviderApiSettings(
          c.var.db,
          c.env,
          provider.id,
          { baseUrl, apiKey: parsed.data.apiKey },
          c.var.user!.email,
        );
        if (saved.url || saved.key) await changed(c, target, "api");
        return c.json(await apiSettings(c.var.db, provider.id));
      })
      // Reads the provider's price file now, at most once a minute.
      .post("/check", async (c) => {
        const { provider } = await resolve(c);
        if (!provider.priceUrl) throw new AppError("PROVIDER_INVALID");
        const { check } = await view(c, provider);
        if (check && Date.now() - check.checkedAt.getTime() < CHECK_AGAIN_MS) {
          throw new AppError("RATE_LIMITED", { retryAfter: CHECK_AGAIN_MS / 1000 });
        }
        await checkPrices(c.env, new Date(), fetch, provider.id);
        return c.json(await view(c, provider));
      })
  );
}

export const providerAccountRoutes = new Hono<AppEnv>()
  .use("*", requireUser, requireWorkspace)
  .get("/", async (c) => c.json(await view(c, await ownProvider(c))))
  // Members see which URL and key are saved too; only managers change them.
  .get("/api", async (c) => c.json(await apiSettings(c.var.db, (await ownProvider(c)).id)))
  .use("*", requireManager)
  .route("/", consoleRoutes(own));

/** Mounted at /api/admin/provider-account/:provider, after Access and requireOperator. */
export const adminProviderAccountRoutes = new Hono<AppEnv>()
  .get("/", async (c) => c.json(await view(c, (await named(c)).provider)))
  .route("/", consoleRoutes(named));

async function changed(
  c: Context<AppEnv>,
  { provider, workspaceId }: Console,
  change: "listing" | "compliance" | "price_file" | "price_file_removed" | "hidden" | "api",
) {
  // An operator's change goes in the audit log too, since it may land in no workspace's Activity.
  if (c.var.accessIdentity) audit(c, "provider listing changed", { provider: provider.id, change });
  if (!workspaceId) return;
  await recordChange(c, workspaceId, {
    type: "settings.provider_listing",
    data: { provider: provider.id, change },
  });
}
