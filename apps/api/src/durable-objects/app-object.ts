import { DurableObject } from "cloudflare:workers";
import { withAppDatabase } from "../db/connect.ts";
import type { Env } from "../env.ts";

/** What every Durable Object here extends, so its `env.DB` is the database the app is on. */
export abstract class AppObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withAppDatabase(env));
  }
}
