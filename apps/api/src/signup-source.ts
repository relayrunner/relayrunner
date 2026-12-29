// Where new users came from (@relayrunner/signup-source), for the Slack signup ping and PostHog.
// It has its own table and never throws, so a problem here can't stop anyone signing up.
import { formatSource, parseSource, type SignupSource } from "@relayrunner/signup-source";
import { inArray } from "drizzle-orm";
import { type Db, schema } from "./db/index.ts";
import { log } from "./log.ts";

/** Saves what a new user's sign-up carried, if it's a source. */
export async function saveSignupSource(db: Db, userId: string, value: unknown) {
  const source = parseSource(value);
  if (!source) return;
  try {
    await db
      .insert(schema.userSignupSource)
      .values({ userId, source: formatSource(source) })
      .onConflictDoNothing();
  } catch (error) {
    log.error("signup.source_not_saved", "signup source not saved", { userId, error });
  }
}

/** The sources of these users, for those who have one. */
export async function signupSources(db: Db, userIds: string[]): Promise<Map<string, SignupSource>> {
  const sources = new Map<string, SignupSource>();
  if (userIds.length === 0) return sources;
  try {
    const rows = await db
      .select()
      .from(schema.userSignupSource)
      .where(inArray(schema.userSignupSource.userId, userIds));
    for (const row of rows) {
      const source = parseSource(row.source);
      if (source) sources.set(row.userId, source);
    }
  } catch (error) {
    log.error("signup.sources_not_read", "signup sources not read", { error });
  }
  return sources;
}
