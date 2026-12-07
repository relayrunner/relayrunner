import type { AccessEnv } from "@relayrunner/access";

export interface Env extends AccessEnv {
  API: Fetcher;
}
