// Creates (or fixes) the Boat environment the adapter starts sandboxes in, on the account a key
// belongs to. Run it once per Boat account, for example when the provider console gets a key for a
// new account:
//
//   BOAT_KEY=boat_... pnpm --filter @relayrunner/provider-catalog boat-environment
//
// The key needs Boat's environment actions (an admin or full-access key). Delete it afterwards: the
// provider console's own key only needs the `ci` preset. Safe to run again; it only sets the switches.
import { ENVIRONMENT } from "./adapter.ts";

const BASE = "https://boat.dev/api/v1";
const key = process.env.BOAT_KEY;
if (!key) {
  console.error("Usage: BOAT_KEY=boat_... node providers/catalog/boat/setup-environment.ts");
  process.exit(2);
}

// Nothing of the account's goes in but the sandbox's own key, which reaches only that sandbox: the
// setup script uses it to stop the sandbox once the runner exits.
const SWITCHES = {
  safeForThirdParties: false,
  passGithub: false,
  passSecrets: false,
  passAgentsCredentials: false,
  passSandboxCredentials: true,
};

interface Environment {
  id: string;
  name: string;
  effective: Record<string, boolean>;
  envContents?: string;
  secretFiles?: unknown[];
  selectedRepositories?: unknown[];
}

async function boat(method: string, path: string, body?: unknown) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(`Boat answered ${response.status}: ${JSON.stringify(answer)}`);
  return answer ?? {};
}

const listed = (await boat("GET", "/environments")).environments as Environment[] | undefined;
let environment = listed?.find((e) => e.name === ENVIRONMENT);
if (!environment) {
  const created = (await boat("POST", "/environments", { name: ENVIRONMENT })).environments as
    | Environment[]
    | undefined;
  environment = created?.find((e) => e.name === ENVIRONMENT);
  if (!environment) throw new Error("Boat created the environment but didn't list it");
  console.log(`created ${ENVIRONMENT} (${environment.id})`);
}
// Boat ignores the switches on create, so they're always set here.
const updated = (await boat("PUT", `/environments/${environment.id}`, SWITCHES))
  .environment as Environment;
console.log(`effective: ${JSON.stringify(updated.effective)}`);

const leaks = [
  updated.envContents?.trim() && "variables",
  updated.secretFiles?.length && "secret files",
  updated.selectedRepositories?.length && "repositories",
].filter(Boolean);
if (leaks.length) {
  console.error(`${ENVIRONMENT} still holds ${leaks.join(", ")}: remove them in Boat first.`);
  process.exit(1);
}
const wrong = Object.entries(SWITCHES).filter(
  ([name, value]) => name !== "safeForThirdParties" && updated.effective[name] !== value,
);
if (wrong.length) {
  console.error(`Boat didn't take: ${wrong.map(([name]) => name).join(", ")}`);
  process.exit(1);
}
console.log(`${ENVIRONMENT} is ready.`);
