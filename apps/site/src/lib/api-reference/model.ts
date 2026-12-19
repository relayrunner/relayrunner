/*
 * Turns an OpenAPI 3.1 document into what the API reference pages render (ApiReference.astro):
 * resources (one per tag) holding their object and their endpoints, each endpoint with its
 * parameters, body, answers and a request and response example. Everything is worked out at build
 * time, so the pages are plain HTML.
 */

type Json = any;

export interface Field {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  /** Allowed values, for an enum. */
  values?: string[];
  default?: string;
  children: Field[];
}

export interface Answer {
  status: string;
  description: string;
  example?: string;
}

export interface Endpoint {
  id: string;
  method: string;
  path: string;
  summary: string;
  description?: string;
  params: { label: string; fields: Field[] }[];
  body: Field[];
  returns: { status: string; description: string; fields: Field[] } | undefined;
  errors: Answer[];
  request: string;
  response?: { status: string; example: string };
}

export interface Model {
  id: string;
  name: string;
  description?: string;
  fields: Field[];
  example: string;
  /** Show the top-level fields' child attributes open. Deeper levels stay closed. */
  expanded?: boolean;
}

export interface Resource {
  id: string;
  name: string;
  description?: string;
  model?: Model;
  endpoints: Endpoint[];
}

export interface Reference {
  title: string;
  description?: string;
  baseUrl: string;
  auth?: string;
  resources: Resource[];
}

const METHODS = ["get", "post", "put", "patch", "delete"];

export const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Follows a local $ref, keeping the description written next to it. */
const deref = (doc: Json, node: Json, seen = new Set<string>()): Json => {
  if (!node || typeof node !== "object" || !node.$ref) return node;
  const ref: string = node.$ref;
  if (seen.has(ref)) return {};
  const target = ref
    .replace(/^#\//, "")
    .split("/")
    .reduce((n: Json, key: string) => n?.[key], doc);
  const { $ref: _, ...rest } = node;
  return { ...deref(doc, target, new Set([...seen, ref])), ...rest };
};

/** A schema with its null branch and allOf parts folded in. */
const flatten = (doc: Json, raw: Json): { schema: Json; nullable: boolean } => {
  let schema = deref(doc, raw) ?? {};
  let nullable = false;
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) {
      const parts = schema[key].map((p: Json) => deref(doc, p));
      const real = parts.filter((p: Json) => p.type !== "null");
      if (real.length < parts.length) nullable = true;
      // An open enum, `anyOf: [{ enum }, { type: "string" }]`: the known values of a set a minor
      // version can add to. Shown as an enum, like a closed one.
      const known = real.find((p: Json) => Array.isArray(p.enum));
      const other = real.find((p: Json) => p !== known);
      if (real.length === 2 && known && other?.type === "string" && !other.enum && !other.const) {
        const { [key]: _, ...rest } = schema;
        schema = { type: "string", ...known, ...rest };
      } else if (real.length === 1) {
        const { [key]: _, ...rest } = schema;
        schema = { ...real[0], ...rest };
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    const { allOf, ...rest } = schema;
    schema = allOf
      .map((p: Json) => flatten(doc, p).schema)
      .reduce(
        (a: Json, b: Json) => ({
          ...a,
          ...b,
          properties: { ...a.properties, ...b.properties },
          required: [...(a.required ?? []), ...(b.required ?? [])],
        }),
        rest,
      );
  }
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t: string) => t !== "null");
    if (types.length < schema.type.length) nullable = true;
    schema = { ...schema, type: types.length === 1 ? types[0] : types };
  }
  return { schema, nullable };
};

const typeName = (doc: Json, raw: Json): string => {
  const { schema, nullable } = flatten(doc, raw);
  let t: string;
  if (schema.type === "array") {
    const item = flatten(doc, schema.items ?? {}).schema;
    t = `array of ${item.type === "object" || !item.type ? "objects" : `${item.type}s`}`;
  } else if (Array.isArray(schema.type)) t = schema.type.join(" or ");
  else if (schema.enum) t = "enum";
  else if (schema.const !== undefined && !schema.type) t = typeof schema.const;
  else t = schema.type ?? (schema.properties ? "object" : schema.anyOf ? "one of" : "any");
  if (schema.format && typeof t === "string" && !t.startsWith("array"))
    t = `${t} (${schema.format})`;
  return nullable ? `${t}, nullable` : t;
};

const fieldsOf = (doc: Json, raw: Json, depth = 0): Field[] => {
  let { schema } = flatten(doc, raw);
  if (schema.type === "array") schema = flatten(doc, schema.items ?? {}).schema;
  if (!schema.properties || depth > 4) return [];
  const required = new Set<string>(schema.required ?? []);
  return Object.entries(schema.properties).map(([name, prop]) =>
    field(doc, name, prop, required.has(name), depth),
  );
};

const field = (doc: Json, name: string, raw: Json, required: boolean, depth = 0): Field => {
  const { schema } = flatten(doc, raw);
  const description: string | undefined = raw?.description ?? schema.description;
  return {
    name,
    type: typeName(doc, raw),
    required,
    description,
    values: schema.enum?.map(String),
    default: schema.default === undefined ? undefined : JSON.stringify(schema.default),
    children: fieldsOf(doc, schema, depth + 1),
  };
};

/** A plausible value for a schema that has no example of its own. */
const sample = (doc: Json, raw: Json, name = "", depth = 0): Json => {
  const { schema, nullable } = flatten(doc, raw);
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (schema.enum) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  if (depth > 5) return null;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    const out: Record<string, Json> = {};
    for (const [key, prop] of Object.entries(schema.properties ?? {}))
      out[key] = sample(doc, prop, key, depth + 1);
    return out;
  }
  if (type === "array") return schema.items ? [sample(doc, schema.items, name, depth + 1)] : [];
  if (type === "integer" || type === "number") return schema.minimum ?? 1;
  if (type === "boolean") return true;
  if (type === "string") {
    if (schema.format === "date-time") return "2026-12-16T18:04:11Z";
    if (schema.format === "date") return "2026-12-16";
    return nullable ? null : name ? `${name}` : "string";
  }
  return nullable ? null : {};
};

const json = (value: Json): string => JSON.stringify(value, null, 2);

const bodySchema = (doc: Json, op: Json): { schema?: Json; example?: Json } => {
  const content = deref(doc, op.requestBody)?.content?.["application/json"];
  return { schema: content?.schema, example: content?.example };
};

const curl = (method: string, url: string, headers: string[], body?: Json): string => {
  const lines = [`curl ${method === "GET" ? "" : `-X ${method} `}${url}`];
  for (const h of headers) lines.push(`  -H "${h}"`);
  if (body !== undefined) {
    lines.push(`  -H "Content-Type: application/json"`);
    lines.push(`  -d '${json(body).replace(/\n/g, "\n  ")}'`);
  }
  return lines.join(" \\\n");
};

export interface Options {
  /** The tag each path's operations belong to, when the spec has no tags of its own. */
  tagFor?: (path: string) => string;
  /** The schema shown as a tag's object, by tag name. */
  models?: Record<string, string>;
  /** Header lines every example request carries. */
  headers?: string[];
  /**
   * Objects that no endpoint returns but the API still defines, such as a file the provider
   * publishes, each shown as a resource of its own after the others. `schema` points into `doc`,
   * a JSON Schema of their own, such as `#/$defs/version2`.
   */
  objects?: {
    name: string;
    object: string;
    description?: string;
    doc: Json;
    schema: string;
    example: Json;
    /** Show the top-level fields' child attributes open. Deeper levels stay closed. */
    expanded?: boolean;
  }[];
}

export const buildReference = (doc: Json, options: Options = {}): Reference => {
  const server = doc.servers?.[0];
  let baseUrl: string = server?.url ?? "";
  for (const [key, v] of Object.entries<Json>(server?.variables ?? {}))
    baseUrl = baseUrl.replace(`{${key}}`, v.default);
  const headers = options.headers ?? ["Authorization: Bearer $TOKEN"];

  const tags: { name: string; description?: string }[] = [...(doc.tags ?? [])];
  const byTag = new Map<string, Endpoint[]>();
  const usedIds = new Set<string>();
  // A schema's example, from an answer that returns it, for its object section.
  const examples = new Map<string, Json>();

  for (const [path, item] of Object.entries<Json>(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      const tag: string = op.tags?.[0] ?? options.tagFor?.(path) ?? "Other";
      if (!tags.some((t) => t.name === tag)) tags.push({ name: tag });

      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])].map((p: Json) =>
        deref(doc, p),
      );
      const groups = [
        ["path", "Path parameters"],
        ["query", "Query parameters"],
        ["header", "Headers"],
      ]
        .map(([where, label]) => ({
          label,
          fields: params
            .filter((p: Json) => p.in === where)
            .map((p: Json) => ({
              ...field(doc, p.name, { ...p.schema, description: p.description }, !!p.required),
            })),
        }))
        .filter((g) => g.fields.length > 0);

      const { schema: reqSchema, example: reqExample } = bodySchema(doc, op);
      const body = reqSchema ? fieldsOf(doc, reqSchema) : [];

      const answers = Object.entries<Json>(op.responses ?? {}).map(([status, raw]) => {
        const r = deref(doc, raw);
        const content = r?.content?.["application/json"];
        return { status, r, content };
      });
      for (const a of answers) {
        const name = a.content?.schema?.$ref?.split("/").pop();
        if (name && a.content.example !== undefined && !examples.has(name))
          examples.set(name, a.content.example);
      }
      const ok = answers.find((a) => a.status.startsWith("2"));
      const okExample = ok?.content
        ? (ok.content.example ?? (ok.content.schema ? sample(doc, ok.content.schema) : undefined))
        : undefined;

      const samplePath = path.replace(/\{([^}]+)\}/g, (_m, name) => {
        const p = params.find((x: Json) => x.in === "path" && x.name === name);
        const v = p?.example ?? p?.schema?.example ?? deref(doc, p?.schema ?? {})?.examples?.[0];
        return v === undefined ? `{${name}}` : String(v);
      });
      const requiredQuery = params.filter((p: Json) => p.in === "query" && p.required);
      const query = requiredQuery.length
        ? `?${requiredQuery.map((p: Json) => `${p.name}=${p.example ?? sample(doc, p.schema, p.name)}`).join("&")}`
        : "";
      const extraHeaders = params
        .filter((p: Json) => p.in === "header" && p.required)
        .map((p: Json) => `${p.name}: ${p.example ?? sample(doc, p.schema, p.name)}`);
      const reqBody = reqSchema ? (reqExample ?? sample(doc, reqSchema)) : undefined;

      let id = slug(op.operationId ?? `${method}-${path}`);
      while (usedIds.has(id)) id = `${id}-2`;
      usedIds.add(id);

      const endpoint: Endpoint = {
        id,
        method: method.toUpperCase(),
        path,
        summary: op.summary ?? `${method.toUpperCase()} ${path}`,
        description: op.description,
        params: groups,
        body,
        returns: ok
          ? {
              status: ok.status,
              description: ok.r?.description ?? "",
              fields: ok.content?.schema ? fieldsOf(doc, ok.content.schema) : [],
            }
          : undefined,
        errors: answers
          .filter((a) => !a.status.startsWith("2"))
          .map((a) => ({
            status: a.status,
            description: a.r?.description ?? "",
            example: a.content?.example ? json(a.content.example) : undefined,
          })),
        request: curl(
          method.toUpperCase(),
          `${baseUrl}${samplePath}${query}`,
          [...headers, ...extraHeaders],
          reqBody,
        ),
        response:
          okExample === undefined
            ? undefined
            : { status: ok?.status ?? "200", example: json(okExample) },
      };
      byTag.set(tag, [...(byTag.get(tag) ?? []), endpoint]);
    }
  }

  const resources: Resource[] = tags
    .filter((t) => byTag.has(t.name))
    .map((t) => {
      const id = slug(t.name);
      const modelName = options.models?.[t.name] ?? (t as Json)["x-model"];
      const raw = modelName ? doc.components?.schemas?.[modelName] : undefined;
      const model: Model | undefined = raw
        ? {
            id: `${id}-object`,
            name: modelName,
            description: deref(doc, raw).description,
            fields: fieldsOf(doc, raw),
            example: json(examples.get(modelName) ?? sample(doc, raw)),
          }
        : undefined;
      return {
        id,
        name: t.name,
        description: t.description,
        model,
        endpoints: byTag.get(t.name) ?? [],
      };
    });

  for (const o of options.objects ?? []) {
    const id = slug(o.name);
    const raw = deref(o.doc, { $ref: o.schema });
    resources.push({
      id,
      name: o.name,
      description: o.description,
      model: {
        id: `${id}-object`,
        name: o.object,
        description: raw.description,
        fields: fieldsOf(o.doc, raw),
        example: json(o.example),
        expanded: o.expanded,
      },
      endpoints: [],
    });
  }

  return {
    title: doc.info?.title ?? "API reference",
    description: doc.info?.description,
    baseUrl,
    resources,
  };
};
