/**
 * Feature flags for the operator MCP server (list_flags, set_flag): reads and changes flags in the
 * Flagship app over Cloudflare's REST API. The FLAGS binding (src/flags.ts) only evaluates, so this
 * needs FLAGSHIP_API_TOKEN, an app-scoped token with Flagship App Write on that one app
 * (docs/feature-flags.md). Without it, both tools answer that flags aren't set up.
 *
 * set_flag gives one target its own rule: a workspace, a user or the operators. It drops the
 * target's old rules and, when the value differs from the flag's default, puts a new rule first, so
 * the newest targeted change wins over broader rules. "Everyone" changes the default variation and
 * keeps every rule, so turning it back off leaves the targeted rules as they were.
 */
import { FLAG_KEYS } from "@relayrunner/api-types";
import { AppError } from "@relayrunner/errors";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";

const API = "https://api.cloudflare.com/client/v4";

interface Condition {
  attribute: string;
  operator: string;
  value: unknown;
}

export interface Rule {
  priority: number;
  conditions: (Condition | { logical_operator: string; clauses: unknown[] })[];
  serve_variation: string;
  rollout?: { percentage: number; attribute?: string };
}

export interface Flag {
  key: string;
  type: string;
  enabled: boolean;
  default_variation: string;
  variations: Record<string, unknown>;
  rules: Rule[];
  description?: string | null;
  metadata?: Record<string, unknown>;
}

export type FlagTarget =
  | { everyone: true }
  | { operators: true }
  | { workspaceId: string }
  | { userId: string };

/** A targeted rule's one condition, as set_flag writes it. */
function targetCondition(target: Exclude<FlagTarget, { everyone: true }>): Condition {
  if ("operators" in target) return { attribute: "role", operator: "equals", value: "operator" };
  if ("workspaceId" in target)
    return { attribute: "workspaceId", operator: "equals", value: target.workspaceId };
  return { attribute: "userId", operator: "equals", value: target.userId };
}

/** The attribute values that name the target, so rules written by hand count too (a slug rule). */
function targetMatchers(
  target: Exclude<FlagTarget, { everyone: true }>,
  slug?: string,
): Record<string, unknown[]> {
  if ("operators" in target) return { role: ["operator"] };
  if ("workspaceId" in target)
    return { workspaceId: [target.workspaceId], ...(slug ? { workspaceSlug: [slug] } : {}) };
  return { userId: [target.userId], targetingKey: [target.userId] };
}

const isCondition = (c: Rule["conditions"][number]): c is Condition => "attribute" in c;

/**
 * The rules without the target's own: single-condition rules with no rollout that name it, by
 * `equals` or in an `in` list. A list keeps its other values. Other rules stay as they are.
 */
export function withoutTarget(rules: Rule[], matchers: Record<string, unknown[]>): Rule[] {
  return rules.flatMap((rule) => {
    const [only] = rule.conditions;
    if (rule.rollout || rule.conditions.length !== 1 || !isCondition(only)) return [rule];
    const names = matchers[only.attribute];
    if (!names) return [rule];
    if (only.operator === "equals") return names.includes(only.value) ? [] : [rule];
    if (only.operator === "in" && Array.isArray(only.value)) {
      const rest = only.value.filter((value) => !names.includes(value));
      if (rest.length === only.value.length) return [rule];
      return rest.length ? [{ ...rule, conditions: [{ ...only, value: rest }] }] : [];
    }
    return [rule];
  });
}

/** The variation names for true and false, or an error for a flag that isn't a boolean. */
export function booleanVariations(flag: Flag) {
  const name = (value: boolean) =>
    Object.entries(flag.variations).find(([, v]) => v === value)?.[0];
  const on = name(true);
  const off = name(false);
  if (flag.type !== "boolean" || !on || !off)
    throw new AppError("INVALID_REQUEST", {
      message: `${flag.key} isn't an on/off flag; change it in the Cloudflare dashboard.`,
    });
  return { on, off };
}

/** The flag after giving the target `on`. */
export function applyTarget(flag: Flag, target: FlagTarget, on: boolean, slug?: string): Flag {
  const variations = booleanVariations(flag);
  const serve = on ? variations.on : variations.off;
  if ("everyone" in target) return { ...flag, default_variation: serve };
  const rules = withoutTarget(flag.rules, targetMatchers(target, slug));
  const own: Rule[] =
    serve === flag.default_variation
      ? []
      : [{ priority: 0, conditions: [targetCondition(target)], serve_variation: serve }];
  return {
    ...flag,
    rules: [...own, ...rules].map((rule, i) => ({ ...rule, priority: i + 1 })),
  };
}

/** A new on/off flag, off for everyone. */
export function newFlag(key: string): Flag {
  return {
    key,
    type: "boolean",
    enabled: true,
    default_variation: "off",
    variations: { on: true, off: false },
    rules: [],
  };
}

// --- Names for people ---------------------------------------------------------------------------

interface Names {
  workspaces: Map<string, { name: string; slug: string }>;
  users: Map<string, string>;
}

/** Workspace names and user emails for the ids rules mention. */
async function namesFor(db: Db, flags: Flag[]): Promise<Names> {
  const ids = { workspaceId: new Set<string>(), userId: new Set<string>() };
  for (const flag of flags)
    for (const rule of flag.rules)
      for (const c of rule.conditions) {
        if (!isCondition(c) || !(c.attribute === "workspaceId" || c.attribute === "userId"))
          continue;
        for (const value of Array.isArray(c.value) ? c.value : [c.value])
          if (typeof value === "string") ids[c.attribute].add(value);
      }
  const [workspaces, users] = await Promise.all([
    ids.workspaceId.size
      ? db
          .select({
            id: schema.workspace.id,
            name: schema.workspace.name,
            slug: schema.workspace.slug,
          })
          .from(schema.workspace)
          .where(inArray(schema.workspace.id, [...ids.workspaceId]))
      : [],
    ids.userId.size
      ? db
          .select({ id: schema.user.id, email: schema.user.email })
          .from(schema.user)
          .where(inArray(schema.user.id, [...ids.userId]))
      : [],
  ]);
  return {
    workspaces: new Map(workspaces.map((w) => [w.id, { name: w.name, slug: w.slug }])),
    users: new Map(users.map((u) => [u.id, u.email])),
  };
}

function conditionText(c: Rule["conditions"][number], names: Names): string {
  if (!isCondition(c)) return JSON.stringify(c);
  const values = Array.isArray(c.value) ? c.value : [c.value];
  const label = (value: unknown) => {
    if (c.attribute === "workspaceId" && typeof value === "string") {
      const workspace = names.workspaces.get(value);
      return workspace ? `${workspace.name} (${value})` : String(value);
    }
    if (c.attribute === "userId" && typeof value === "string")
      return names.users.get(value) ?? String(value);
    return String(value);
  };
  if (c.attribute === "role" && c.operator === "equals" && c.value === "operator")
    return "operators";
  const kind = { workspaceId: "workspace", workspaceSlug: "workspace", userId: "user" }[
    c.attribute
  ];
  if (kind && (c.operator === "equals" || c.operator === "in"))
    return `${kind}${values.length > 1 ? "s" : ""} ${values.map(label).join(", ")}`;
  return `${c.attribute} ${c.operator} ${JSON.stringify(c.value)}`;
}

function ruleText(flag: Flag, rule: Rule, names: Names) {
  const value = flag.variations[rule.serve_variation];
  const serve = typeof value === "boolean" ? (value ? "on" : "off") : rule.serve_variation;
  const who = rule.conditions.length
    ? rule.conditions.map((c) => conditionText(c, names)).join(" and ")
    : "everyone else";
  const share = rule.rollout ? ` (${rule.rollout.percentage}% of them)` : "";
  return `${serve} for ${who}${share}`;
}

/** One flag in words, for list_flags and the set_flag preview. */
function describeFlag(flag: Flag, names: Names) {
  const value = flag.variations[flag.default_variation];
  const everyone = typeof value === "boolean" ? (value ? "on" : "off") : flag.default_variation;
  return {
    key: flag.key,
    everyone,
    disabled: !flag.enabled || undefined,
    rules: flag.enabled ? flag.rules.map((rule) => ruleText(flag, rule, names)) : [],
  };
}

function summary(flag: Flag, names: Names) {
  const { everyone, rules } = describeFlag(flag, names);
  return [`${everyone} for everyone`, ...rules.map((rule) => `then ${rule}`)].join("; ");
}

// --- Flagship REST API --------------------------------------------------------------------------

type Fetch = typeof fetch;

/** The Flagship app's REST API, or an error saying the token isn't set. */
export function flagship(env: Env, fetcher: Fetch = fetch) {
  const token = env.FLAGSHIP_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const app = env.FLAGSHIP_APP_ID;
  if (!token || !account || !app) throw new AppError("FLAGS_NOT_CONFIGURED");
  const base = `${API}/accounts/${account}/flagship/apps/${app}/flags`;

  async function call<T>(path: string, init?: { method: string; body: unknown }) {
    const response = await fetcher(base + path, {
      method: init?.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init ? JSON.stringify(init.body) : undefined,
    });
    if (response.status === 404) return null;
    const body = (await response.json().catch(() => null)) as {
      result?: T;
      result_info?: { cursor?: string | null };
      errors?: { message: string }[];
    } | null;
    if (!response.ok || !body?.result) {
      const why = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new AppError("FLAGSHIP_UNAVAILABLE", { message: `Flagship answered: ${why}` });
    }
    return { result: body.result, cursor: body.result_info?.cursor ?? null };
  }

  return {
    async list() {
      const flags: Flag[] = [];
      let cursor: string | null = null;
      do {
        const query: string = `?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
        const page = await call<Flag[]>(query);
        if (!page) break;
        flags.push(...page.result);
        cursor = page.cursor;
      } while (cursor);
      return flags;
    },
    async get(key: string) {
      return (await call<Flag>(`/${encodeURIComponent(key)}`))?.result ?? null;
    },
    async create(flag: Flag) {
      await call(``, { method: "POST", body: writable(flag) });
    },
    async put(flag: Flag) {
      await call(`/${encodeURIComponent(flag.key)}`, { method: "PUT", body: writable(flag) });
    },
  };
}

// PUT clears what it isn't sent, so send every field the flag has; leave out the read-only ones.
function writable(flag: Flag) {
  const { key, default_variation, variations, rules, enabled, description, metadata } = flag;
  return {
    key,
    default_variation,
    variations,
    enabled,
    rules: rules.map(({ priority, conditions, serve_variation, rollout }) => ({
      priority,
      conditions,
      serve_variation,
      ...(rollout ? { rollout } : {}),
    })),
    ...(description ? { description } : {}),
    ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
  };
}

// --- The ops tools ------------------------------------------------------------------------------

/** Every flag in words, and the keys only the code or only Flagship has. */
export async function listFlags(env: Env, db: Db, fetcher?: Fetch) {
  const flags = await flagship(env, fetcher).list();
  const names = await namesFor(db, flags);
  const inFlagship = new Set(flags.map((flag) => flag.key));
  const inCode = new Set<string>(FLAG_KEYS);
  return {
    flags: flags
      .map((flag) => ({ ...describeFlag(flag, names), inCode: inCode.has(flag.key) }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    notInFlagship: FLAG_KEYS.filter((key) => !inFlagship.has(key)),
  };
}

export const SetFlagArgs = z
  .object({
    key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    on: z.boolean(),
    workspaceId: z.string().min(1).max(100).optional(),
    userId: z.string().min(1).max(100).optional(),
    operators: z.literal(true).optional(),
    everyone: z.literal(true).optional(),
  })
  .refine(
    (args) =>
      [args.workspaceId, args.userId, args.operators, args.everyone].filter(Boolean).length === 1,
    "Pass one of workspace_id, user_id, operators or everyone.",
  );
export type SetFlagArgs = z.infer<typeof SetFlagArgs>;

function targetOf(args: SetFlagArgs): FlagTarget {
  if (args.workspaceId) return { workspaceId: args.workspaceId };
  if (args.userId) return { userId: args.userId };
  return args.operators ? { operators: true } : { everyone: true };
}

/** What set_flag would do: the flag before and after, and whether it has to be created first. */
export async function planFlagChange(env: Env, db: Db, args: SetFlagArgs, fetcher?: Fetch) {
  const api = flagship(env, fetcher);
  let flag = await api.get(args.key);
  const create = !flag;
  if (!flag) {
    if (!(FLAG_KEYS as readonly string[]).includes(args.key))
      throw new AppError("NOT_FOUND", {
        message: `There's no flag ${args.key} in Flagship or in FLAG_KEYS.`,
      });
    flag = newFlag(args.key);
  }
  const target = targetOf(args);
  if (!flag.enabled && !("everyone" in target))
    throw new AppError("INVALID_REQUEST", {
      message: `${args.key} is disabled in Flagship, so it's off for everyone whatever its rules say. Turn it on for everyone, or enable it in the Cloudflare dashboard first.`,
    });

  let who = "everyone";
  let slug: string | undefined;
  if ("workspaceId" in target) {
    const [workspace] = await db
      .select({ name: schema.workspace.name, slug: schema.workspace.slug })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, target.workspaceId))
      .limit(1);
    if (!workspace) throw new AppError("NOT_FOUND", { message: "No such workspace." });
    who = `the ${workspace.name} workspace`;
    slug = workspace.slug;
  } else if ("userId" in target) {
    const [user] = await db
      .select({ email: schema.user.email })
      .from(schema.user)
      .where(eq(schema.user.id, target.userId))
      .limit(1);
    if (!user) throw new AppError("NOT_FOUND", { message: "No such user." });
    who = user.email;
  } else if ("operators" in target) who = "operators";

  const next = applyTarget(flag, target, args.on, slug);
  const names = await namesFor(db, [flag, next]);
  const before = summary(flag, names);
  const after = summary(next, names);
  if (!create && before === after && flag.enabled === next.enabled)
    throw new AppError("INVALID_REQUEST", {
      message: `${args.key} is already ${args.on ? "on" : "off"} for ${who}: ${before}.`,
    });
  const created = create ? `Create ${args.key} in Flagship (off for everyone), then turn` : "Turn";
  const preview = `${created} ${args.key} ${args.on ? "on" : "off"} for ${who}. It becomes: ${after}${create ? "" : ` (now ${before})`}. Takes effect within about 30 seconds.`;
  return { preview, flag: next, create };
}

/** Writes the planned flag. */
export async function writeFlag(env: Env, plan: { flag: Flag; create: boolean }, fetcher?: Fetch) {
  const api = flagship(env, fetcher);
  if (plan.create) await api.create(plan.flag);
  else await api.put(plan.flag);
}
