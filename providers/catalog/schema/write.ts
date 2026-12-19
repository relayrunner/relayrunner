// Writes the JSON Schema for each manifest from schema.ts.
import { writeFileSync } from "node:fs";
import { z } from "zod";
import { MANIFESTS } from "./schema.ts";

export const jsonSchema = (schema: z.ZodType) =>
  `${JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2)}\n`;

if (import.meta.main)
  for (const [file, schema] of Object.entries(MANIFESTS))
    writeFileSync(new URL(file, import.meta.url), jsonSchema(schema));
