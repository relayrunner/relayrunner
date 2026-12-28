/*
 * An API reference page as Markdown, for its .md and .txt versions and the Copy page button:
 * the same resources, objects and endpoints the page shows, with the example request and response
 * as code blocks.
 */
import type { Field } from "./model";
import { type ApiReferencePage, referenceOf } from "./pages";

const fieldLines = (fields: Field[], depth = 0): string[] =>
  fields.flatMap((f) => {
    const pad = "  ".repeat(depth);
    const meta = [f.type, f.required ? "required" : "", f.default ? `default \`${f.default}\`` : ""]
      .filter(Boolean)
      .join(", ");
    const values = f.values?.length ? ` One of ${f.values.map((v) => `\`${v}\``).join(", ")}.` : "";
    const description = f.description ? `: ${f.description.replace(/\s*\n\s*/g, " ")}` : "";
    return [
      `${pad}- \`${f.name}\` (${meta})${description}${values}`,
      ...fieldLines(f.children, depth + 1),
    ];
  });

const block = (lang: string, code: string) => `\`\`\`${lang}\n${code}\n\`\`\``;

export const referenceMarkdown = (page: ApiReferencePage, site: URL): string => {
  const ref = referenceOf(page);
  const out: string[] = [`# ${page.title}`, `> ${page.description}`];
  if (ref.description) out.push(ref.description.trim());
  out.push(
    `${page.aside?.label ?? "Base URL"}: \`${page.aside?.value ?? ref.baseUrl}\`\n\n${page.specLabel ?? "OpenAPI spec"}: ${new URL(page.specUrl, site).href}`,
  );

  for (const r of ref.resources) {
    out.push(`## ${r.name}`);
    if (r.description) out.push(r.description);
    out.push(
      [
        ...(r.model ? [`- The ${r.model.name} object`] : []),
        ...r.endpoints.map(
          (e) => `- ${e.summary}: \`${[e.method, e.path].filter(Boolean).join(" ")}\``,
        ),
      ].join("\n"),
    );

    if (r.model) {
      out.push(`### The ${r.model.name} object`);
      if (r.model.description) out.push(r.model.description);
      out.push(`Attributes:\n\n${fieldLines(r.model.fields).join("\n")}`);
      out.push(block("json", r.model.example));
    }

    for (const e of r.endpoints) {
      out.push(`### ${e.summary}`, `\`${[e.method, e.path].filter(Boolean).join(" ")}\``);
      if (e.description) out.push(e.description);
      for (const g of e.params) out.push(`${g.label}:\n\n${fieldLines(g.fields).join("\n")}`);
      if (e.body.length) out.push(`Body:\n\n${fieldLines(e.body).join("\n")}`);
      if (e.returns) {
        const fields = e.returns.fields.length
          ? `\n\n${fieldLines(e.returns.fields).join("\n")}`
          : "";
        out.push(`Returns ${e.returns.status}: ${e.returns.description}${fields}`);
      }
      if (e.errors.length) {
        out.push(`Errors:\n\n${e.errors.map((x) => `- ${x.status}: ${x.description}`).join("\n")}`);
      }
      // A call (the adapter's) has no method: its example is TypeScript and its answer a value.
      out.push(
        e.method
          ? `Request:\n\n${block("sh", e.request)}`
          : `Example:\n\n${block("ts", e.request)}`,
      );
      if (e.response)
        out.push(
          `${e.response.status ? `Response ${e.response.status}` : "Answer"}:\n\n${block("json", e.response.example)}`,
        );
    }
  }
  return `${out.join("\n\n")}\n`;
};
