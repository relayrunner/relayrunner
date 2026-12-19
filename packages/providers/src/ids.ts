// Every provider RelayRunner knows by id, in the order lists show them. Its own module, so the
// files that build index.ts's tables can read it before index.ts has run.

export const PROVIDER_IDS = [
  "blacksmith",
  "depot",
  "namespace",
  "warpbuild",
  "ubicloud",
  "boat",
  "runs-on",
  "starsling",
  "monkci",
  "runloft",
  "latchkey",
  "berrybox",
  "celesto",
  "instabox",
  "lizard",
  "groundbox",
  "checklane",
  "avrea",
  "luxor",
  "flamewill",
  "homemade",
  "jog",
  "heaven",
  "tuist",
  "github",
  "cloudflare",
  "modal",
  "mock",
  "other",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];
