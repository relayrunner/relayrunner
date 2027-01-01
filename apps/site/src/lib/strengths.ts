// The integrations index and homepage share the same highlights. We pick each provider's
// headline and calculate its number and the category rankings from the checked-in snapshot.
import { BASE_BOOK, listRate, PROVIDERS } from "@relayrunner/providers";
import {
  cellKey,
  entryPlan,
  minuteText,
  RUNNER_TABLE_ROWS,
  UNPRICED_TABLE_ROWS,
} from "@relayrunner/providers/runner-table";
import { benchmarkScore } from "./benchmarks";
import { integrationPath, type IntegrationId } from "./integrations";

export const NEEDS = [
  { id: "ci", label: "Linux CI" },
  { id: "cost", label: "Cost per CI run" },
  { id: "free", label: "Free to start" },
  { id: "mac", label: "Mac apps" },
  { id: "windows", label: "Windows builds" },
  { id: "docker", label: "Docker builds" },
  { id: "cached", label: "Docker rebuilds" },
  { id: "cache", label: "Cache restores" },
  { id: "parallel", label: "Big test matrices" },
  { id: "arm", label: "Arm builds" },
  { id: "compile", label: "Heavy compiles" },
  { id: "disk", label: "Disk-heavy tests" },
  { id: "write", label: "Large file writes" },
  { id: "install", label: "Package installs" },
  { id: "personal", label: "Personal repos" },
] as const;

export type NeedId = (typeof NEEDS)[number]["id"];

const MEASURES = {
  ci: "faster Linux x64 CI",
  cost: "as many CI runs per dollar",
  mac: "faster macOS CI",
  docker: "faster cold Docker builds",
  cached: "faster cached Docker rebuilds",
  cache: "faster 1 GB cache restores",
  arm: "faster Linux Arm CI",
  compile: "faster Redis builds",
  disk: "as many disk syncs per second",
  write: "the sequential write speed",
  install: "faster package installs",
};
type Measure = keyof typeof MEASURES;
type PlanFeature = Exclude<NeedId, Measure>;

interface Strength {
  stat: string;
  line: string;
  score?: number;
}

const windows = (usd: number): Strength => ({
  stat: `$${usd.toFixed(3)}`,
  line: "a Windows minute, vs GitHub’s $0.010",
  score: -usd,
});
const FREE_MINUTES: Strength = { stat: "3,000", line: "free minutes a month" };
const NO_LIMIT: Strength = { stat: "No limit", line: "on jobs at once" };
const ANY_REPO: Strength = { stat: "Any repo", line: "works on personal accounts" };

interface Provider {
  id: IntegrationId;
  main: Measure | "free";
  features?: Partial<Record<PlanFeature, Strength>>;
}

const LIST: Provider[] = [
  { id: "avrea", main: "arm" },
  { id: "beam", main: "compile" },
  {
    id: "blacksmith",
    main: "cached",
    features: {
      free: { stat: "3,000", line: "plan minutes a month" },
      windows: windows(0.008),
      parallel: NO_LIMIT,
    },
  },
  { id: "boat", main: "cost" },
  { id: "celesto", main: "install" },
  { id: "checklane", main: "disk", features: { free: FREE_MINUTES, personal: ANY_REPO } },
  { id: "depot", main: "disk", features: { windows: windows(0.008), parallel: NO_LIMIT } },
  { id: "flamewill", main: "arm" },
  {
    id: "github",
    main: "free",
    features: { free: { stat: "Free", line: "on public repos, nothing to set up" } },
  },
  {
    id: "groundbox",
    main: "mac",
    features: { free: FREE_MINUTES, windows: windows(0.007), personal: ANY_REPO },
  },
  { id: "heaven", main: "cost" },
  { id: "homemade", main: "cost" },
  { id: "instabox", main: "cost" },
  { id: "jog", main: "ci" },
  { id: "latchkey", main: "cached" },
  { id: "luxor", main: "cached" },
  { id: "monkci", main: "cached" },
  { id: "namespace", main: "compile" },
  { id: "runs-on", main: "docker" },
  {
    id: "runloft",
    main: "cost",
    features: {
      free: FREE_MINUTES,
      windows: windows(0.007),
      parallel: { stat: "200", line: "jobs at once" },
    },
  },
  { id: "starsling", main: "compile", features: { parallel: NO_LIMIT } },
  { id: "tuist", main: "cache" },
  { id: "ubicloud", main: "write" },
  { id: "warpbuild", main: "mac", features: { parallel: NO_LIMIT } },
];

const accents: Partial<Record<IntegrationId, string>> = {
  avrea: "#dda751",
  bead: "#ff855f",
  berrybox: "#ff608a",
  blacksmith: "#eef046",
  boat: "#8f9cff",
  celesto: "#ff7a59",
  checklane: "#d6f04a",
  flamewill: "#ff7041",
  groundbox: "#f0905a",
  house: "#ff299e",
  jog: "#a7c47a",
  lizard: "#34d399",
  luxor: "#f7c548",
  namespace: "#8ea2ff",
  quietrobot: "#55c49b",
  runloft: "#ef7a46",
  "runs-on": "#f0c868",
  tuist: "#ab86ff",
  ubicloud: "#ff7a3d",
  warpbuild: "#3fcf7a",
};
export const brandColor = (id: IntegrationId) => accents[id];

export const brandFill = (color?: string) => ({
  style: color ? `--brand: ${color}` : undefined,
  "data-dark": !color || undefined,
});

const nameOf = (id: IntegrationId) => (id === "jog" ? "Jog Max" : PROVIDERS[id].name);
const labelOf = (need: NeedId) => NEEDS.find(({ id }) => id === need)!.label;

export const STRENGTH_CARDS = LIST.map(({ id, main, features }) => {
  const entry = entryPlan(id);
  const rate =
    id === "jog"
      ? listRate(BASE_BOOK, id, "jog-max-2vcpu")
      : RUNNER_TABLE_ROWS.find((row) => row.id === id)?.cells[cellKey("linux", 2)]?.usd;
  const byProfile = id !== "runs-on" && UNPRICED_TABLE_ROWS.some((row) => row.id === id);
  return {
    id,
    main,
    features,
    color: brandColor(id),
    name: nameOf(id),
    href: integrationPath(id),
    logo: `/providers/${id}.svg`,
    plan:
      id === "github"
        ? "Free with GitHub"
        : id === "runs-on"
          ? "Your AWS account"
          : (entry?.plan ?? "—"),
    price: rate ? `${minuteText(rate)}/min` : byProfile ? "By profile" : "",
  };
}).sort((a, b) => a.name.localeCompare(b.name));

export interface CardFace {
  id: IntegrationId;
  title: string;
  proof: string;
  star: boolean;
}

function measured(id: IntegrationId, need: Measure): Strength | undefined {
  // RunsOn reports just the AWS bill, before the separate license.
  if (id === "runs-on" && need === "cost") return;
  const score = benchmarkScore(id, need);
  // A lead that rounds to 1.0× isn't a meaningful highlight.
  if (!score || score < 1.05) return;
  return { stat: `${score.toFixed(score >= 10 ? 0 : 1)}×`, line: MEASURES[need], score };
}

function headline(id: IntegrationId, main: Provider["main"]): CardFace {
  if (main === "free")
    return { id, title: "Public repos", proof: "Free, nothing to set up", star: false };
  const strength = measured(id, main);
  if (!strength)
    throw new Error(`Review the ${main} highlight for ${id} after refreshing RunnersBench`);
  return { id, title: labelOf(main), proof: `${strength.stat} ${strength.line}`, star: false };
}

function isMeasure(need: NeedId): need is Measure {
  return Object.hasOwn(MEASURES, need);
}

// Show the six leaders plus anyone whose headline is this workload. Rank on the raw
// medians, but star everyone tied at the displayed precision.
function forNeed(need: NeedId): CardFace[] {
  const rows = STRENGTH_CARDS.flatMap(({ id, main, features }) => {
    const strength = isMeasure(need) ? measured(id, need) : features?.[need];
    return strength ? [{ id, main, ...strength }] : [];
  });
  const ranked = isMeasure(need) || need === "windows";
  if (ranked) rows.sort((a, b) => b.score! - a.score!);
  return rows
    .filter((row, i) => !ranked || i < 6 || row.main === need)
    .map(({ id, stat, line }) => ({
      id,
      title: stat,
      proof: line,
      star: ranked && stat === rows[0].stat,
    }));
}

export const CARD_FACES: Record<"all" | NeedId, CardFace[]> = {
  all: STRENGTH_CARDS.map(({ id, main }) => headline(id, main)),
  ...(Object.fromEntries(NEEDS.map(({ id }) => [id, forNeed(id)])) as Record<NeedId, CardFace[]>),
};

export function alsoGoodAt(id: IntegrationId) {
  const need = LIST.find((provider) => provider.id === id)?.main;
  if (!need || need === "free") return null;
  return {
    label: labelOf(need),
    items: CARD_FACES[need]
      .filter((row) => row.id !== id)
      .slice(0, 3)
      .map(({ id, title, proof }) => ({
        id,
        name: nameOf(id),
        href: integrationPath(id),
        logo: `/providers/${id}.svg`,
        stat: title,
        line: proof,
      })),
  };
}

// The homepage starts with five cards, then rotates the rest into those slots.
const HOME_PICKS: IntegrationId[] = [
  "groundbox",
  "heaven",
  "jog",
  "tuist",
  "luxor",
  "celesto",
  "starsling",
  "ubicloud",
  "warpbuild",
  "homemade",
  "avrea",
  "runs-on",
  "depot",
];

export const HOME_HIGHLIGHTS = HOME_PICKS.map((id) => {
  const { name, href, logo, color } = STRENGTH_CARDS.find((card) => card.id === id)!;
  const { title, proof } = CARD_FACES.all.find((face) => face.id === id)!;
  return { id, tag: title, proof, name, href, logo, color };
});
