// Job type names: the built-in ids, and any other name, which is a custom type someone set
// themselves (job-type-settings.ts).
import { JOB_TYPES, type JobType, MAX_JOB_TYPE_LENGTH } from "@relayrunner/api-types";
import { z } from "zod";

const BUILT_IN = new Set<string>(JOB_TYPES);

// Names people write for the built-in types, matched without case.
const ALIASES: Record<string, JobType> = {
  tests: "test",
  testing: "test",
  builds: "build",
  linting: "lint",
  "end-to-end": "e2e",
  "end to end": "e2e",
  deploys: "deploy",
  deployment: "deploy",
};

/** A type as written, as a built-in id when it names one, else the custom name trimmed. */
function typeName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  const lower = name.toLowerCase();
  if (BUILT_IN.has(lower)) return lower;
  return ALIASES[lower] ?? name;
}

/** A type someone wrote, in relayrunner.yml or the dashboard. */
export const jobTypeNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_JOB_TYPE_LENGTH)
  .transform(typeName);

/** A built-in type for any type, for advice that needs one: custom types count as `other`. */
export const builtInType = (type: string | null): JobType | null =>
  type === null ? null : BUILT_IN.has(type) ? (type as JobType) : "other";
