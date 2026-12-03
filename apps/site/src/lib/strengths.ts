// What each runner cloud is good at, for the cards on /integrations and the homepage. The page lists
// situations a team is in ("Mac apps", "Cost per build") down the side. "Everything" leads each card
// with what the provider is good for ("Docker builds") and one number as proof, by name. A picked
// situation leads with its number instead, since every card shares the situation; in a ranked one
// they share one measure too, best first, and the best gets a star.
//
// The numbers come from RunnersBench (https://runnersbench.com, 4 vCPU runners against GitHub's own,
// median of 3 runs, November 30, 2026) and from each provider's pricing page (Windows minutes, free
// minutes, concurrency).
import { PROVIDERS } from "@relayrunner/providers";
import {
  cellKey,
  entryPlan,
  minuteText,
  RUNNER_TABLE_ROWS,
  UNPRICED_TABLE_ROWS,
} from "@relayrunner/providers/runner-table";
import { integrationPath, type IntegrationId } from "./integrations";

export const STRENGTHS_AS_OF = "November 30, 2026";

/** The situations down the side, in the order they're listed. */
export const NEEDS = [
  { id: "cost", label: "Cost per build" },
  { id: "free", label: "Free to start" },
  { id: "mac", label: "Mac apps" },
  { id: "windows", label: "Windows builds" },
  { id: "docker", label: "Docker builds" },
  { id: "cache", label: "Cache-heavy builds" },
  { id: "parallel", label: "Big test matrices" },
  { id: "arm", label: "Arm" },
  { id: "compile", label: "Heavy compiles" },
  { id: "disk", label: "Disk-heavy tests" },
  { id: "install", label: "Package installs" },
  { id: "personal", label: "Personal repos" },
] as const;

export type NeedId = (typeof NEEDS)[number]["id"];

/** Situations where every card shares one measure, so they're ranked and the best is starred. */
const RANKED = new Set<NeedId>(["cost", "mac", "windows", "docker", "compile", "disk", "install"]);

interface Strength {
  /** The big number, e.g. "3.2×". */
  stat: string;
  /** The line under it, at most two lines on a card. */
  line: string;
  /** Higher is better. Only ranked situations have one. */
  score?: number;
  /** The proof line under a card's tag, where "<stat> <situation's proof>" doesn't fit. */
  proof?: string;
}

// Lines say "GitHub‑hosted" with a non-breaking hyphen so a card never splits it across lines.
const cost = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "the builds per $1 of GitHub‑hosted",
  score,
});
const mac = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "faster Mac builds than GitHub‑hosted",
  score,
});
const windows = (usd: number): Strength => ({
  stat: `$${usd.toFixed(3)}`,
  line: "a Windows minute, vs GitHub’s $0.010",
  score: -usd,
});
const docker = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "faster Docker builds from a cold cache",
  score,
});
const compile = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "faster Redis compile than GitHub‑hosted",
  score,
});
const disk = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "GitHub‑hosted’s disk sync rate",
  score,
});
const install = (stat: string, score: number): Strength => ({
  stat: `${stat}×`,
  line: "faster apt-get installs than GitHub‑hosted",
  score,
});
const FREE_MINUTES: Strength = { stat: "3,000", line: "free minutes a month" };
const NO_LIMIT: Strength = { stat: "No limit", line: "on jobs at once" };
const CACHE: Strength = {
  stat: "Drop-in",
  line: "faster actions/cache, no workflow changes",
  proof: "Faster actions/cache, no workflow changes",
};
const ANY_REPO: Strength = {
  stat: "Any repo",
  line: "works on personal accounts",
};

interface Provider {
  id: IntegrationId;
  /** Brand color for the label and number. Unset uses the page's ink. */
  color?: string;
  /** The situation its "Everything" card shows. */
  main: NeedId;
  /** A headline for "Everything" that isn't one of its situations' measures, with its card tag. */
  hero?: Strength & { label: string; tag: string; proof: string };
  strengths: Partial<Record<NeedId, Strength>>;
}

const LIST: Provider[] = [
  {
    id: "blacksmith",
    color: "#eef046",
    main: "docker",
    strengths: {
      docker: docker("3.2", 3.2),
      mac: mac("2.9", 2.88),
      free: { stat: "3,000", line: "plan minutes a month" },
      windows: windows(0.008),
      cache: CACHE,
      parallel: NO_LIMIT,
    },
  },
  {
    id: "boat",
    color: "#8f9cff",
    main: "cost",
    strengths: { cost: cost("45", 45.3) },
  },
  {
    id: "celesto",
    color: "#ff7a59",
    main: "install",
    strengths: {
      install: install("9.1", 9.13),
      cost: cost("23", 22.5),
      cache: CACHE,
    },
  },
  {
    id: "checklane",
    color: "#d6f04a",
    main: "disk",
    strengths: {
      docker: docker("3.1", 3.12),
      disk: disk("30", 29.8),
      compile: compile("2.6", 2.61),
      free: FREE_MINUTES,
      personal: ANY_REPO,
    },
  },
  {
    id: "depot",
    main: "arm",
    strengths: {
      docker: docker("1.9", 1.92),
      arm: {
        stat: "17×",
        line: "the disk syncs on Arm, 1 of 4 top scores",
        proof: "17× faster Arm disk syncs",
      },
      mac: mac("3.1", 3.09),
      disk: disk("14", 13.6),
      windows: windows(0.008),
      cache: CACHE,
      parallel: NO_LIMIT,
    },
  },
  {
    id: "github",
    main: "free",
    strengths: {
      free: {
        stat: "Free",
        line: "on public repos, nothing to set up",
        proof: "Free, nothing to set up",
      },
    },
  },
  {
    id: "groundbox",
    color: "#f0905a",
    main: "mac",
    hero: {
      label: "Mac apps",
      tag: "Cheap Mac builds",
      stat: "5.7×",
      line: "less per Mac build, and 3.8× faster",
      proof: "5.7× less per Mac build",
    },
    strengths: {
      docker: docker("2.1", 2.095),
      mac: mac("3.8", 3.76),
      free: FREE_MINUTES,
      windows: windows(0.007),
      personal: ANY_REPO,
    },
  },
  { id: "instabox", main: "cost", strengths: { cost: cost("73", 72.6) } },
  {
    id: "luxor",
    color: "#f7c548",
    main: "install",
    strengths: {
      docker: docker("2.1", 2.1),
      install: install("10.8", 10.84),
      compile: compile("2.6", 2.6),
      mac: mac("2.4", 2.37),
      disk: disk("28", 27.9),
    },
  },
  { id: "monkci", main: "cache", strengths: { cache: CACHE } },
  {
    id: "namespace",
    color: "#8ea2ff",
    main: "compile",
    strengths: { docker: docker("2.1", 2.14), compile: compile("2.4", 2.43) },
  },
  {
    id: "runloft",
    color: "#ef7a46",
    main: "cost",
    strengths: {
      cost: cost("4", 4.0),
      arm: { stat: "32", line: "vCPU Arm runners" },
      free: FREE_MINUTES,
      windows: windows(0.007),
      parallel: { stat: "200", line: "jobs at once" },
    },
  },
  {
    id: "starsling",
    main: "compile",
    hero: {
      label: "Heavy compiles",
      tag: "Heavy compiles",
      stat: "4.0×",
      line: "the all-core CPU, top on the bench",
      proof: "Fastest CPU on the bench",
    },
    strengths: { compile: compile("2.5", 2.51), parallel: NO_LIMIT },
  },
  {
    id: "ubicloud",
    color: "#ff7a3d",
    main: "cache",
    hero: {
      label: "Big file writes",
      tag: "Big file writes",
      stat: "12×",
      line: "GitHub‑hosted’s sequential write speed",
      proof: "12× faster sequential writes",
    },
    strengths: { cache: CACHE },
  },
  {
    id: "warpbuild",
    color: "#3fcf7a",
    main: "mac",
    strengths: {
      mac: mac("3.1", 3.11),
      arm: { stat: "1.1×", line: "faster Arm builds" },
      parallel: NO_LIMIT,
    },
  },
];

const LABELS = Object.fromEntries(NEEDS.map((need) => [need.id, need.label])) as Record<
  NeedId,
  string
>;

/** One card's face for one situation: a big line, a proof line under it and the star. */
export interface CardFace {
  id: IntegrationId;
  title: string;
  proof: string;
  star: boolean;
}

/** A card's fixed parts: logo, name, link, entry plan and the list price of a 2 vCPU Linux x64 minute. */
export const STRENGTH_CARDS = LIST.map((provider) => {
  const { id } = provider;
  const entry = entryPlan(id);
  const cell = RUNNER_TABLE_ROWS.find((row) => row.id === id)?.cells[cellKey("linux", 2)];
  return {
    id,
    color: provider.color,
    name: PROVIDERS[id].name,
    href: integrationPath(id),
    logo: `/providers/${id}.svg`,
    plan: id === "github" ? "Free with GitHub" : (entry?.plan ?? "—"),
    price: cell
      ? `${minuteText(cell.usd)}/min`
      : UNPRICED_TABLE_ROWS.find((row) => row.id === id)
        ? "By profile"
        : "",
  };
}).sort((a, b) => a.name.localeCompare(b.name));

// What a provider is good for, as a card's big line, and the short proof that follows its number.
// A provider's headline brings its own, as does any strength with a `proof`.
const TAGS: Partial<Record<NeedId, string>> = {
  cost: "Cheap builds",
  free: "Public repos",
  mac: "Mac builds",
  docker: "Docker builds",
  cache: "Cache-heavy builds",
  install: "Big installs",
  disk: "Disk-heavy tests",
  compile: "Heavy compiles",
  arm: "Arm builds",
};
const PROOFS: Partial<Record<NeedId, string>> = {
  cost: "the builds per dollar",
  mac: "faster than GitHub‑hosted",
  docker: "faster from a cold cache",
  install: "faster apt-get",
  disk: "faster disk syncs",
  compile: "faster compiles",
};

/** A provider's strength as a tag and proof, e.g. "Mac builds" and "3.8× faster than GitHub‑hosted". */
function tagged(provider: Provider, pick: NeedId | "hero", tag?: string) {
  const strength = pick === "hero" ? provider.hero! : provider.strengths[pick]!;
  tag ??= pick === "hero" ? provider.hero!.tag : TAGS[pick];
  const suffix = pick === "hero" ? undefined : PROOFS[pick];
  const proof = strength.proof ?? (suffix && `${strength.stat} ${suffix}`);
  if (!tag || !proof) throw new Error(`No tag or proof for ${provider.id} ${pick}`);
  return { tag, proof };
}

const byId = (id: IntegrationId) => LIST.find((each) => each.id === id)!;

/** "Everything": what each provider is good for, by name, no stars. */
function everything(): CardFace[] {
  return STRENGTH_CARDS.map(({ id }) => {
    const provider = byId(id);
    const { tag, proof } = tagged(provider, provider.hero ? "hero" : provider.main);
    return { id, title: tag, proof, star: false };
  });
}

/** The providers with a strength in one situation: ranked best first with the best starred, or by name. */
function ranking(need: NeedId) {
  const ranked = RANKED.has(need);
  const rows = STRENGTH_CARDS.flatMap(({ id }) => {
    const strength = byId(id).strengths[need];
    return strength ? [{ id, strength }] : [];
  });
  if (ranked) rows.sort((a, b) => b.strength.score! - a.strength.score!);
  // A tie in the number shown stars every card that shows it.
  const top = ranked ? rows[0]?.strength.stat : undefined;
  return rows.map((row) => ({ ...row, star: row.strength.stat === top }));
}

/** Every situation's cards, keyed by situation ("all" is Everything). */
export const CARD_FACES: Record<"all" | NeedId, CardFace[]> = {
  all: everything(),
  ...(Object.fromEntries(
    NEEDS.map((need) => [
      need.id,
      ranking(need.id).map(({ id, strength, star }) => ({
        id,
        title: strength.stat,
        proof: strength.line,
        star,
      })),
    ]),
  ) as Record<NeedId, CardFace[]>),
};

/** A provider's brand color, or undefined to use the page's ink. */
export const brandColor = (id: IntegrationId) => LIST.find((each) => each.id === id)?.color;

/**
 * What a provider is good at, as short chips for its own page: its headline first. A strength whose
 * number only makes sense with its line (CACHE's "0" workflow changes) shows its label alone.
 */
export function strengthChips(id: IntegrationId): { stat: string; label: string }[] {
  const provider = LIST.find((each) => each.id === id);
  if (!provider) return [];
  const needs = Object.keys(provider.strengths) as NeedId[];
  needs.sort((a, b) => Number(b === provider.main) - Number(a === provider.main));
  const chips = needs.map((need) => {
    const strength = provider.strengths[need]!;
    return {
      stat: strength === CACHE ? "" : strength.stat,
      // "3,000 free minutes a month" reads better than "3,000 Free to start".
      label: need === "free" ? strength.line : LABELS[need],
    };
  });
  // A headline that isn't one of the situations (Ubicloud's file writes) leads; one that is stays
  // with that situation's own measure, so the chip matches the benchmarks below it.
  const hero = provider.hero;
  return hero && !Object.values(LABELS).includes(hero.label)
    ? [{ stat: hero.stat, label: hero.label }, ...chips]
    : chips;
}

/**
 * The other runner clouds that lead on the provider's ranked headline, best first, for "Also good
 * at" on its page. Null when the provider has no ranked strength.
 */
export function alsoGoodAt(id: IntegrationId) {
  const provider = LIST.find((each) => each.id === id);
  if (!provider) return null;
  const needs = Object.keys(provider.strengths) as NeedId[];
  const need = RANKED.has(provider.main) ? provider.main : needs.find((each) => RANKED.has(each));
  if (!need) return null;
  const own = provider.strengths[need]!;
  const others = ranking(need)
    .filter((row) => row.id !== id)
    .slice(0, 3);
  return {
    label: LABELS[need],
    own,
    items: others.map((face) => ({
      id: face.id,
      name: PROVIDERS[face.id].name,
      href: integrationPath(face.id),
      logo: `/providers/${face.id}.svg`,
      stat: face.strength.stat,
      line: face.strength.line,
    })),
  };
}

// The homepage's highlight cards: what a provider is good for, with one number against GitHub-hosted
// as proof. The first five show and main.ts rotates the rest in. "hero" picks the provider's own
// headline; a third item overrides the tag.
const HOME_PICKS: [IntegrationId, NeedId | "hero", string?][] = [
  ["groundbox", "mac"],
  ["instabox", "cost", "Cheapest builds"],
  ["luxor", "install"],
  ["checklane", "disk"],
  ["namespace", "compile"],
  ["celesto", "install"],
  ["starsling", "hero"],
  ["ubicloud", "hero"],
  ["warpbuild", "mac"],
  ["boat", "cost", "Cheapest builds"],
  ["depot", "arm"],
  ["groundbox", "hero"],
];

export const HOME_HIGHLIGHTS = HOME_PICKS.map(([id, pick, tag]) => {
  const { name, href, logo, color } = STRENGTH_CARDS.find((card) => card.id === id)!;
  return { id, ...tagged(byId(id), pick, tag), name, href, logo, color };
});
