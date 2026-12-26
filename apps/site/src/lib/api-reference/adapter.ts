/*
 * The adapter reference (/docs/providers/adapter-reference), built from the adapter interface's
 * own source (providers/adapter/index.ts) at build time, so the page can't drift from the code.
 * oxc-parser reads the file; every field, its type, whether it's required and its doc comment come
 * from there. The prose around them (what each call is for, the examples) is written here.
 */
import { parseSync } from "oxc-parser";
import { type Endpoint, type Field, type Reference, type Resource, slug } from "./model";

type Node = any;

const [source] = Object.values(
  import.meta.glob("../../../../../providers/adapter/index.ts", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>,
);
if (!source) throw new Error("The adapter reference can't find providers/adapter/index.ts");

const { program, comments } = parseSync("index.ts", source);

/** The doc comment right before a node, as Markdown, or undefined when it has none. */
const docOf = (node: Node): string | undefined => {
  const comment = comments.findLast(
    (c: Node) =>
      c.type === "Block" &&
      c.value.startsWith("*") &&
      c.end <= node.start &&
      /^\s*(export\s+)?$/.test(source.slice(c.end, node.start)),
  );
  if (!comment) return undefined;
  return comment.value
    .replace(/^\*/, "")
    .split("\n")
    .map((line: string) => line.replace(/^\s*\* ?/, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
};

const text = (node: Node): string => source.slice(node.start, node.end);

/** Every exported declaration, by name, with its doc comment. */
const declarations = new Map<string, { node: Node; doc?: string }>();
for (const statement of program.body as Node[]) {
  const decl: Node =
    statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
  if (!decl) continue;
  if (decl.type === "VariableDeclaration") {
    for (const d of decl.declarations)
      declarations.set(d.id.name, { node: d.init, doc: docOf(statement) });
  } else if (decl.id?.name) declarations.set(decl.id.name, { node: decl, doc: docOf(statement) });
}

const unwrap = (type: Node): Node =>
  type?.type === "TSTypeAnnotation" ? type.typeAnnotation : type;

/** The string values of a literal union, a reference to one, or `(typeof LIST)[number]`. */
const valuesOf = (raw: Node): string[] | undefined => {
  const type = unwrap(raw);
  if (type.type === "TSLiteralType") return [String(type.literal.value)];
  if (type.type === "TSUnionType") {
    const parts = type.types.map(valuesOf);
    return parts.every(Boolean) ? parts.flat() : undefined;
  }
  if (type.type === "TSTypeReference") {
    const target = declarations.get(type.typeName.name)?.node;
    if (target?.type === "TSTypeAliasDeclaration") return valuesOf(target.typeAnnotation);
  }
  if (type.type === "TSParenthesizedType") return valuesOf(type.typeAnnotation);
  const query =
    type.type === "TSIndexedAccessType" &&
    (type.objectType.type === "TSParenthesizedType"
      ? type.objectType.typeAnnotation
      : type.objectType);
  if (query?.type === "TSTypeQuery") {
    const list = declarations.get(query.exprName.name)?.node;
    const array = list?.type === "TSAsExpression" ? list.expression : list;
    if (array?.type === "ArrayExpression") return array.elements.map((e: Node) => String(e.value));
  }
  return undefined;
};

/** The members of an object type: a type literal, or a reference to a local interface. */
const membersOf = (raw: Node): Node[] | undefined => {
  const type = unwrap(raw);
  if (type.type === "TSTypeLiteral") return type.members;
  if (type.type === "TSArrayType") return membersOf(type.elementType);
  if (type.type === "TSTypeReference") {
    const target = declarations.get(type.typeName.name)?.node;
    if (target?.type === "TSInterfaceDeclaration") return target.body.body;
  }
  if (type.type === "TSUnionType") {
    const real = type.types.filter((t: Node) => t.type !== "TSNullKeyword");
    if (real.length === 1) return membersOf(real[0]);
  }
  return undefined;
};

/** How a type reads in the reference: its own text, with `enum` for a set of strings. */
const typeName = (raw: Node): string => {
  const type = unwrap(raw);
  const values = valuesOf(type);
  if (values && values.length > 1) return "enum";
  if (type.type === "TSTypeLiteral") return "object";
  return text(type).replace(/\s+/g, " ");
};

const fieldsOf = (members: Node[], depth = 0): Field[] =>
  members.map((m: Node) => {
    const type = m.type === "TSMethodSignature" ? null : m.typeAnnotation;
    const children = type && depth < 3 ? membersOf(type) : undefined;
    const values = type ? valuesOf(type) : undefined;
    return {
      name: m.key.name,
      type: type
        ? typeName(type)
        : `(${m.params.map(text).join(", ")}) => ${text(unwrap(m.returnType))}`,
      required: !m.optional,
      description: docOf(m),
      values: values && values.length > 1 ? values : undefined,
      children: children ? fieldsOf(children, depth + 1) : [],
    };
  });

/** A type's fields: an interface's, or the merged branches of a union of object types. */
const typeFields = (name: string): Field[] => {
  const node = declarations.get(name)?.node;
  if (node?.type === "TSInterfaceDeclaration") return fieldsOf(node.body.body);
  if (node?.type === "TSTypeAliasDeclaration" && node.typeAnnotation.type === "TSUnionType") {
    // StartResult: one branch per `ok`. A field is required when every branch has it.
    const branches: Node[][] = node.typeAnnotation.types.map((t: Node) => t.members);
    const out: Field[] = [];
    for (const members of branches) {
      const ok = members.find((m: Node) => m.key.name === "ok");
      const when = ok ? `When \`ok\` is \`${text(unwrap(ok.typeAnnotation))}\`.` : "";
      for (const f of fieldsOf(members)) {
        if (f.name === "ok") {
          if (!out.some((o) => o.name === "ok"))
            out.push({
              ...f,
              type: "boolean",
              description: "Whether you took the lease.",
            });
          continue;
        }
        out.push({ ...f, description: [when, f.description].filter(Boolean).join(" ") });
      }
    }
    return out;
  }
  throw new Error(`The adapter reference has no type ${name} in providers/adapter/index.ts`);
};

/** The `ProviderAdapter` calls, each with its parameters and return type. */
const adapter = declarations.get("ProviderAdapter")!.node;
const calls = new Map<string, Node>(adapter.body.body.map((m: Node) => [m.key.name, m]));

// What each argument is, shared by every call that takes it.
const ARGUMENTS: Record<string, string> = {
  ctx: "What the call can reach: `fetch` and a clock. See [the AdapterContext object](/docs/providers/adapter-reference#adaptercontext-object).",
  account:
    "The API key for RelayRunner's account with you, and the customer. See [the AdapterAccount object](/docs/providers/adapter-reference#adapteraccount-object).",
  lease:
    "The machine to start and the runner to run on it. See [the Lease object](/docs/providers/adapter-reference#lease-object).",
  leaseId: "The lease's id, such as `lse-01jfb3xq7m9k2c4d6e8g0h1j2k`.",
  reason: "Why the lease ends early.",
  ref: "Your id for the machine, as the start answered it in `providerRef`. Missing when the start named none.",
};

const argumentFields = (call: Node): Field[] =>
  call.params.map((p: Node) => {
    const type = unwrap(p.typeAnnotation);
    const values = valuesOf(type);
    return {
      name: p.name,
      type: p.name === "account" ? "AdapterAccount" : typeName(type),
      required: !p.optional,
      description: ARGUMENTS[p.name],
      values: values && values.length > 1 ? values : undefined,
      children: [],
    };
  });

/** A call's answer, without the Promise around it. */
const answerType = (call: Node): Node => {
  const type = unwrap(call.returnType);
  return type.type === "TSTypeReference" && type.typeName.name === "Promise"
    ? type.typeArguments.params[0]
    : type;
};

interface CallPage {
  name: string;
  summary: string;
  description: string;
  returns: string;
  example: string;
  answer: string;
}

const CALLS: CallPage[] = [
  {
    name: "start",
    summary: "Start a runner",
    description:
      "Ask your API for a machine that runs the lease's one-job runner with `./run.sh --jitconfig <config>`. Answer within 10 seconds, retries included, as soon as your API accepts the request, not once the machine boots. Use the lease id as your idempotency key, so a retried start can't start two machines.\n\nA refusal moves the job to the next step in the customer's runner order.",
    returns:
      "Whether you took the lease. See [the StartResult object](/docs/providers/adapter-reference#startresult-object) for every field.",
    example: `await adapter.start(ctx, account, {
  leaseId: "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  customer: "cus-7f2a9c41d0b3e8a51c6f0d92",
  shape: { os: "linux", arch: "x64", cpus: 4, memoryGib: 8 },
  github: { repository: "acme/api", jitConfig: "eyJydW5uZXIiOn..." },
  expiresAt: "2026-12-16T18:09:11Z",
  maxRuntimeSeconds: 3600
})`,
    answer: `{
  "ok": true,
  "providerRef": "vm-8812",
  "acceptedAt": "2026-12-16T18:04:12Z"
}`,
  },
  {
    name: "status",
    summary: "Read a lease's status",
    description:
      "Where the lease's machine is. `starting` until the runner is up, `running`, then `ended` when the runner exited, even after a failed job. `cancelled` after a cancel, and `failed` when the machine went away or never started. Throw when you can't reach your API.",
    returns: "The lease's status, or `unknown` when you have no machine for it.",
    example: `await adapter.status(ctx, account, "lse-01jfb3xq7m9k2c4d6e8g0h1j2k", "vm-8812")`,
    answer: `"running"`,
  },
  {
    name: "cancel",
    summary: "Cancel a lease",
    description:
      "End a lease before its runner ended by itself: the runner didn't come online in time (`not_online`), another runner took the job (`job_taken`, `not_needed`), or the job was cancelled (`job_cancelled`). Stop the machine, and refuse a start for this lease that arrives later.",
    returns:
      "`cancelled` once your API confirms, `unknown` when you have no machine for the lease, or `false` when you couldn't confirm, so the cancel is tried again.",
    example: `await adapter.cancel(ctx, account, "lse-01jfb3xq7m9k2c4d6e8g0h1j2k", "job_taken", "vm-8812")`,
    answer: `"cancelled"`,
  },
  {
    name: "usage",
    summary: "Read a lease's usage",
    description:
      "What the lease's machine used, as quantities. They're priced at the machine the lease was matched to when it started. Count it the way your own billing does, such as from when the command started, and leave out time you don't charge for.",
    returns:
      "The usage, or `null` when you can't say yet. See [the Usage object](/docs/providers/adapter-reference#usage-object) for every field.",
    example: `await adapter.usage(ctx, account, "lse-01jfb3xq7m9k2c4d6e8g0h1j2k", "vm-8812")`,
    answer: `{
  "status": "final",
  "as_of": "2026-12-16T18:11:02Z",
  "lines": [
    {
      "item": "machine",
      "quantity": "384",
      "unit": "machine_second",
      "start": "2026-12-16T18:04:31Z",
      "end": "2026-12-16T18:10:55Z"
    }
  ]
}`,
  },
  {
    name: "release",
    summary: "Release a machine",
    description:
      "Optional. Stop the lease's machine once its job finished. Only for machines that keep running, and billing, after the runner exits, such as sandboxes. Leave it out when your machine ends with its command. It's called after the job ends and retried for up to a day until it answers `true`.",
    returns: "`true` once your API confirms the machine stopped, or `false` to try again.",
    example: `await adapter.release(ctx, account, "lse-01jfb3xq7m9k2c4d6e8g0h1j2k", "vm-8812")`,
    answer: "true",
  },
];

const endpoint = (page: CallPage): Endpoint => {
  const call = calls.get(page.name);
  if (!call) throw new Error(`ProviderAdapter has no call ${page.name}`);
  const answer = answerType(call);
  return {
    id: slug(page.name),
    method: "",
    path: `${page.name}(${call.params.map((p: Node) => p.name).join(", ")})`,
    summary: page.summary,
    description: page.description,
    params: [{ label: "Arguments", fields: argumentFields(call) }],
    body: [],
    returns: {
      status: text(answer),
      description: page.returns,
      fields: [],
    },
    errors: [],
    request: page.example,
    response: { status: "", example: page.answer },
  };
};

interface ObjectPage {
  type: string;
  name: string;
  description: string;
  example: string;
}

const OBJECTS: ObjectPage[] = [
  {
    type: "Lease",
    name: "Lease",
    description:
      "One machine for one job, as `start` receives it. The lease id is chosen for you and names the lease in every later call.",
    example: `{
  "leaseId": "lse-01jfb3xq7m9k2c4d6e8g0h1j2k",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92",
  "shape": { "os": "linux", "arch": "x64", "cpus": 4, "memoryGib": 8 },
  "github": {
    "repository": "acme/api",
    "workflowRunId": 12988154021,
    "runAttempt": 1,
    "workflowJobId": 36211990874,
    "runnerName": "rr-lse-01jfb3xq7m9k",
    "jitConfig": "eyJydW5uZXIiOn..."
  },
  "expiresAt": "2026-12-16T18:09:11Z",
  "maxRuntimeSeconds": 3600
}`,
  },
  {
    type: "StartResult",
    name: "StartResult",
    description: "What `start` answers: the lease taken, or a refusal.",
    example: `{
  "ok": false,
  "refusal": {
    "code": "unsupported",
    "detailCode": "size_unavailable",
    "outcome": "failed",
    "retryAfterSeconds": null
  },
  "message": "No 64 vCPU machines"
}`,
  },
  {
    type: "Refusal",
    name: "Refusal",
    description:
      "Why you said no to a start. The codes are the Provider API's, and the set is closed: a new code needs a new major version.",
    example: `{
  "code": "quota_exceeded",
  "detailCode": "out_of_credit",
  "outcome": "failed",
  "retryAfterSeconds": null
}`,
  },
  {
    type: "Usage",
    name: "Usage",
    description:
      "What a lease used, as `usage` answers it. It holds quantities, and the pricing happens on RelayRunner's side.",
    example: CALLS[3].answer,
  },
  {
    type: "AdapterAccount",
    name: "AdapterAccount",
    description: "The account every call gets.",
    example: `{
  "key": "sk_live_…",
  "customer": "cus-7f2a9c41d0b3e8a51c6f0d92"
}`,
  },
  {
    type: "AdapterContext",
    name: "AdapterContext",
    description:
      "What every call can reach. An adapter has no database and keeps nothing between calls, so it finds a lease's machine again by the lease id or `ref`.",
    example: `const response = await ctx.fetch("https://api.example.dev/v1/vms", {
  method: "POST",
  headers: { authorization: \`Bearer \${account.key}\` },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(6000)
})`,
  },
];

const objectResource = (page: ObjectPage): Resource => {
  const id = slug(page.name);
  return {
    id,
    name: page.name,
    endpoints: [],
    model: {
      id: `${id}-object`,
      name: page.name,
      description: page.description,
      fields: typeFields(page.type),
      example: page.example,
      expanded: true,
    },
  };
};

const INTRO = `An adapter lets RelayRunner start your machines on demand through your own API. It's a TypeScript object with five calls, the \`ProviderAdapter\` interface from \`@relayrunner/provider-adapter\`, which your catalog folder's \`adapter.ts\` exports by default. Each call gets a context, the account, and the lease or its id, and answers in the types below.

The [adapter guide](/docs/providers/adapters) explains how a job runs and how to write, test and ship an adapter. This page lists every call and type.`;

export const adapterReference = (): Reference => ({
  title: "Adapter reference",
  description: INTRO,
  baseUrl: "",
  resources: [
    {
      id: "calls",
      name: "Calls",
      description:
        "Each call handles one lease. `ref` is your id for the machine, from the start's answer.",
      endpoints: CALLS.map(endpoint),
    },
    ...OBJECTS.map(objectResource),
  ],
});
