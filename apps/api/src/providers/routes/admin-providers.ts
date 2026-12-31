/**
 * Operator admin for providers: the code list with operators' rows on top (provider-catalog.ts),
 * editing any provider's text and links, and adding providers by their label prefixes. Needs
 * Cloudflare Access (app.ts) and an operator session (admin.ts). A change applies at once, with no
 * deploy. Removing a row puts a provider in code back as it was, or removes an added one. Status
 * and Featured decide what the Providers page offers; a new provider starts Hidden.
 */
import { isProviderId } from "@relayrunner/providers";
import {
  NO_COMPLIANCE,
  PROVIDER_STATUSES,
  PROVIDER_TRUST,
  USAGE_METHODS,
  type UsageMethods,
  prefixProblem,
  providerIdProblem,
} from "@relayrunner/providers/catalog";
import { and, eq, ne } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../app.ts";
import { createDb, type Db, schema } from "../../db/index.ts";
import { providerUse } from "../../holds.ts";
import { audit } from "../../middleware/admin.ts";
import { forgetCatalog, readCatalog } from "../catalog/provider-catalog.ts";
import { adapterLimits } from "../compute/adapters.ts";
import {
  fieldsOf,
  optionalText,
  type ProviderFields,
  providerWorkspaces,
  saveProvider,
  url,
} from "../catalog/provider-listing.ts";
import { AppError } from "@relayrunner/errors";

const text = (max: number) => z.string().trim().min(1).max(max);
const status = z.enum(PROVIDER_STATUSES);
const trust = z.enum(PROVIDER_TRUST).nullable();

const ProviderBody = z.object({
  name: text(60),
  summary: text(200),
  labels: text(200),
  prefixes: z
    .array(z.string().trim().toLowerCase())
    .max(10)
    .transform((list) => [...new Set(list.filter(Boolean))])
    .default([]),
  example: optionalText(200),
  setup: optionalText(500),
  dashboardUrl: url,
  docsUrl: url,
  logoUrl: url,
  priceUrl: url,
  // Left out: a new provider starts Hidden, and a saved one keeps what it had.
  status: status.optional(),
  featured: z.boolean().optional(),
});

const WorkspaceBody = z.object({ workspace: z.string().trim().toLowerCase().max(100).nullable() });

const NewProviderBody = ProviderBody.extend({ id: z.string().trim().toLowerCase() });

// What the table changes in place. Trust null clears it; a method set to null follows the code again.
const ProviderFlags = z
  .object({
    status: status.optional(),
    featured: z.boolean().optional(),
    trust: trust.optional(),
    method: z.object({ method: z.enum(USAGE_METHODS), on: z.boolean().nullable() }).optional(),
  })
  .refine(
    (body) =>
      body.status !== undefined ||
      body.featured !== undefined ||
      body.trust !== undefined ||
      body.method !== undefined,
  );

/** The switches with one method set, or dropped when null puts it back to the code's choice. */
function withMethod(
  overrides: UsageMethods,
  method: { method: keyof UsageMethods; on: boolean | null },
) {
  const next = { ...overrides };
  if (method.on === null) delete next[method.method];
  else next[method.method] = method.on;
  return next;
}

// Saves a provider's row, replacing any it had, and logs who did it.
async function save(c: Context<AppEnv>, id: string, fields: ProviderFields, msg: string) {
  const status = await saveProvider(createDb(c.env.DB), id, fields, c.var.user!.email);
  audit(c, msg, { id, status });
}

// Each Balance provider's limits, and what's used of them.
async function balanceLimits(db: Db) {
  const at = Date.now();
  const rows = await Promise.all(
    adapterLimits().map(async ([id, limits]) => {
      const used = Object.keys(limits).length ? await providerUse(db, id, at) : null;
      return [id, { limits, used }] as const;
    }),
  );
  return Object.fromEntries(rows);
}

// Mounted under adminRoutes, which requires an operator session.
export const adminProviderRoutes = new Hono<AppEnv>()
  // Read fresh, so the page shows what was just saved.
  .get("/", async (c) => {
    const db = createDb(c.env.DB);
    const [providers, workspaces, balance] = await Promise.all([
      readCatalog(db),
      providerWorkspaces(db),
      balanceLimits(db),
    ]);
    return c.json({ providers, workspaces, balance });
  })
  // Links a provider to the workspace that speaks for it, by the workspace's slug, or unlinks it.
  .put("/:id/workspace", async (c) => {
    const id = c.req.param("id");
    const parsed = WorkspaceBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const db = createDb(c.env.DB);
    if (!(await readCatalog(db)).some((p) => p.id === id)) throw new AppError("NOT_FOUND");
    const link = schema.providerWorkspace;
    const slug = parsed.data.workspace;
    if (!slug) {
      await db.delete(link).where(eq(link.provider, id));
      audit(c, "provider unlinked", { id });
      return c.json({ ok: true });
    }
    const [workspace] = await db
      .select({ id: schema.workspace.id })
      .from(schema.workspace)
      .where(eq(schema.workspace.slug, slug));
    if (!workspace) throw new AppError("WORKSPACE_UNKNOWN");
    const [taken] = await db
      .select({ provider: link.provider })
      .from(link)
      .where(and(eq(link.workspaceId, workspace.id), ne(link.provider, id)));
    if (taken) throw new AppError("PROVIDER_WORKSPACE_TAKEN");
    const values = { workspaceId: workspace.id, linkedBy: c.var.user!.email, linkedAt: new Date() };
    await db
      .insert(link)
      .values({ provider: id, ...values })
      .onConflictDoUpdate({ target: link.provider, set: values });
    audit(c, "provider linked", { id, workspaceId: workspace.id });
    return c.json({ ok: true });
  })
  .post("/", async (c) => {
    const parsed = NewProviderBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const { id, status = "hidden", featured = false, ...fields } = parsed.data;
    const catalog = await readCatalog(createDb(c.env.DB));
    const problem = providerIdProblem(catalog, id) ?? prefixProblem(catalog, id, fields.prefixes);
    if (problem) throw new AppError(problem);
    await save(
      c,
      id,
      { ...fields, status, featured, trust: null, compliance: NO_COMPLIANCE, methodOverrides: {} },
      "provider added",
    );
    return c.json({ ok: true }, 201);
  })
  .put("/:id", async (c) => {
    const id = c.req.param("id");
    const parsed = ProviderBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const catalog = await readCatalog(createDb(c.env.DB));
    const provider = catalog.find((p) => p.id === id);
    if (!provider) throw new AppError("NOT_FOUND");
    if (!isProviderId(id)) {
      const problem = prefixProblem(catalog, id, parsed.data.prefixes);
      if (problem) throw new AppError(problem);
    }
    const kept = fieldsOf(provider);
    const { status = kept.status, featured = kept.featured, ...fields } = parsed.data;
    await save(c, id, { ...kept, ...fields, status, featured }, "provider saved");
    return c.json({ ok: true });
  })
  // Status, Featured, Verified or Community, and the methods to use it, from the table.
  .patch("/:id", async (c) => {
    const id = c.req.param("id");
    const parsed = ProviderFlags.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError("PROVIDER_INVALID");
    const provider = (await readCatalog(createDb(c.env.DB))).find((p) => p.id === id);
    if (!provider) throw new AppError("NOT_FOUND");
    const { status, featured, trust, method } = parsed.data;
    // A method code hasn't built has no switch: it would do nothing.
    if (method && provider.methods[method.method] === undefined)
      throw new AppError("PROVIDER_INVALID");
    const fields = fieldsOf(provider);
    await save(
      c,
      id,
      {
        ...fields,
        status: status ?? fields.status,
        featured: featured ?? fields.featured,
        trust: trust === undefined ? fields.trust : trust,
        methodOverrides: method
          ? withMethod(fields.methodOverrides, method)
          : fields.methodOverrides,
      },
      method
        ? `provider ${method.method} ${method.on === null ? "default" : method.on ? "on" : "off"}`
        : status
          ? `provider ${status}`
          : trust !== undefined
            ? `provider trust ${trust ?? "unset"}`
            : featured
              ? "provider featured"
              : "provider unfeatured",
    );
    return c.json({ ok: true });
  })
  .delete("/:id", async (c) => {
    const id = c.req.param("id");
    const [row] = await createDb(c.env.DB)
      .delete(schema.provider)
      .where(eq(schema.provider.id, id))
      .returning();
    if (!row) throw new AppError("NOT_FOUND");
    forgetCatalog();
    audit(c, isProviderId(id) ? "provider reset" : "provider removed", { id });
    return c.json({ ok: true });
  });
