/**
 * A provider's saved row (the provider table, over the code list in @relayrunner/providers) and the
 * workspace that speaks for it (provider_workspace). Operators edit every field in Admin ›
 * Providers (routes/admin-providers.ts); the linked workspace's owners and admins edit the listing
 * text, links and price file on its Provider page (routes/provider-account.ts).
 */
import { isProviderId } from "@relayrunner/providers";
import {
  type CatalogProvider,
  FIXED_STATUS,
  NO_COMPLIANCE,
  type ProviderCompliance,
  PROVIDER_REGIONS,
  type ProviderStatus,
  type ProviderTrust,
  type UsageMethods,
  SOC2_STATUSES,
  YEAR_MONTH,
  ZERO_DATA_RETENTION,
} from "@relayrunner/providers/catalog";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type Db, isMissingTable, schema } from "../../db/index.ts";
import { forgetCatalog } from "./provider-catalog.ts";

// Blank or left out is null.
const optional = (field: z.ZodType<string>) => field.nullish().transform((value) => value || null);
/** Optional text up to `max` characters; blank is null. */
export const optionalText = (max: number) => optional(z.string().trim().max(max));
/** An optional https:// link; blank is null. */
export const url = optional(
  z
    .string()
    .trim()
    .max(500)
    .refine((value) => !value || value.startsWith("https://")),
);

/**
 * A provider's policy links, data retention, SOC 2 status, region, subprocessors and the month it
 * started operating. Blank is null.
 */
export const ComplianceBody = z
  .object({
    dataPolicyUrl: url,
    privacyPolicyUrl: url,
    termsUrl: url,
    zeroDataRetention: z
      .enum(ZERO_DATA_RETENTION)
      .nullish()
      .transform((v) => v ?? null),
    soc2: z
      .enum(SOC2_STATUSES)
      .nullish()
      .transform((v) => v ?? null),
    region: z
      .enum(PROVIDER_REGIONS)
      .nullish()
      .transform((v) => v ?? null),
    regionOther: optionalText(100),
    subprocessors: optionalText(2000),
    operatingSince: optional(z.string().trim().regex(YEAR_MONTH)),
  })
  // Other needs its name, and only Other keeps one.
  .refine((body) => body.region !== "other" || body.regionOther)
  .transform((body) => ({
    ...body,
    regionOther: body.region === "other" ? body.regionOther : null,
  }));

/** Everything a provider's row holds that someone can edit. */
export interface ProviderFields {
  name: string;
  summary: string;
  labels: string;
  prefixes: string[];
  example: string | null;
  setup: string | null;
  dashboardUrl: string | null;
  docsUrl: string | null;
  logoUrl: string | null;
  priceUrl: string | null;
  status: ProviderStatus;
  /** Null keeps the code's choice for a provider in code. */
  featured: boolean | null;
  /** Set by operators only. */
  trust: ProviderTrust | null;
  compliance: ProviderCompliance;
  /** Operators' switches for the methods to use it; a method left out keeps the code's choice. */
  methodOverrides: UsageMethods;
}

/** A provider's fields as saved now, so a change to some of them keeps the rest. */
export const fieldsOf = (provider: CatalogProvider): ProviderFields => ({
  name: provider.name,
  summary: provider.summary,
  labels: provider.labels,
  prefixes: provider.prefixes,
  example: provider.example ?? null,
  setup: provider.setup ?? null,
  dashboardUrl: provider.dashboardUrl ?? null,
  docsUrl: provider.docsUrl ?? null,
  logoUrl: provider.logoUrl ?? null,
  priceUrl: provider.priceUrl ?? null,
  status: provider.status,
  // A provider in code keeps following the code until someone changes Featured.
  featured: provider.builtIn && !provider.updatedBy ? null : provider.featured,
  trust: provider.trust,
  compliance: provider.compliance ?? NO_COMPLIANCE,
  methodOverrides: provider.methodOverrides,
});

/** Saves a provider's row, replacing any it had, and answers the status it was saved with. */
export async function saveProvider(
  db: Db,
  id: string,
  { compliance, methodOverrides, ...fields }: ProviderFields,
  by: string,
) {
  const values = {
    ...fields,
    ...compliance,
    subscriptionMethodEnabled: methodOverrides.subscription ?? null,
    byokMethodEnabled: methodOverrides.byok ?? null,
    balanceMethodEnabled: methodOverrides.balance ?? null,
    // Providers in code keep their matching in code, and can't be turned off: code matches their
    // labels in more places than the list.
    prefixes: isProviderId(id) ? [] : fields.prefixes,
    logoUrl: isProviderId(id) ? null : fields.logoUrl,
    status: FIXED_STATUS.has(id)
      ? ("live" as const)
      : isProviderId(id) && fields.status === "off"
        ? ("hidden" as const)
        : fields.status,
    updatedBy: by,
    updatedAt: new Date(),
  };
  await db
    .insert(schema.provider)
    .values({ id, ...values })
    .onConflictDoUpdate({ target: schema.provider.id, set: values });
  forgetCatalog();
  return values.status;
}

/** The provider a workspace speaks for, or null. */
export async function linkedProvider(db: Db, workspaceId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ provider: schema.providerWorkspace.provider })
      .from(schema.providerWorkspace)
      .where(eq(schema.providerWorkspace.workspaceId, workspaceId));
    return row?.provider ?? null;
  } catch (error) {
    // Before the table's migration, no workspace speaks for a provider.
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/** The workspace linked to each provider that has one, by provider id. */
export async function providerWorkspaces(db: Db) {
  const link = schema.providerWorkspace;
  try {
    const rows = await db
      .select({
        provider: link.provider,
        id: schema.workspace.id,
        slug: schema.workspace.slug,
        name: schema.workspace.name,
      })
      .from(link)
      .innerJoin(schema.workspace, eq(schema.workspace.id, link.workspaceId));
    return Object.fromEntries(rows.map(({ provider, ...workspace }) => [provider, workspace]));
  } catch (error) {
    if (isMissingTable(error)) return {};
    throw error;
  }
}
