// A small property runner: generate inputs from a seed, and on failure shrink toward a
// simpler input that still fails. The report is enough to replay the case.

export type Rng = () => number;

export function rng(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export const pick = <T>(rand: Rng, items: readonly T[]): T =>
  items[Math.floor(rand() * items.length)]!;

export const bool = (rand: Rng) => rand() < 0.5;

export function shuffle<T>(rand: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface PropertyFailure<T> {
  seed: number;
  run: number;
  original: T;
  shrunk: T;
  message: string;
}

export class PropertyError<T> extends Error {
  readonly failure: PropertyFailure<T>;
  constructor(failure: PropertyFailure<T>) {
    super(
      [
        failure.message,
        `seed: ${failure.seed}`,
        `run: ${failure.run}`,
        `original: ${JSON.stringify(failure.original)}`,
        `shrunk: ${JSON.stringify(failure.shrunk)}`,
      ].join("\n"),
    );
    this.failure = failure;
  }
}

export async function checkProperty<T>(opts: {
  seed: number;
  runs: number;
  generate: (rand: Rng) => T;
  check: (value: T) => Promise<string | null> | string | null;
  shrink: (value: T) => T[];
}): Promise<void> {
  const rand = rng(opts.seed);
  for (let run = 0; run < opts.runs; run++) {
    const original = opts.generate(rand);
    const message = await opts.check(original);
    if (message === null) continue;
    const shrunk = await shrinkValue(original, opts.check, opts.shrink);
    throw new PropertyError({
      seed: opts.seed,
      run,
      original,
      shrunk,
      message: (await opts.check(shrunk)) ?? message,
    });
  }
}

async function shrinkValue<T>(
  start: T,
  check: (value: T) => Promise<string | null> | string | null,
  shrink: (value: T) => T[],
): Promise<T> {
  let current = start;
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of shrink(current)) {
      if (JSON.stringify(candidate) === JSON.stringify(current)) continue;
      if ((await check(candidate)) !== null) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}
