import { RunnerPoolLink } from "../durable-objects/runner-pool-link.ts";
import { memoryState } from "../durable-objects/test-state.ts";
import type { Env } from "../env.ts";

function idFromName(name: string) {
  return { name, equals: (other: DurableObjectId) => other.name === name, toString: () => name };
}

function linkState(poolId: string) {
  let last: Promise<unknown> = Promise.resolve();
  return {
    ...memoryState().ctx,
    id: idFromName(poolId),
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const next = last.then(fn);
      last = next.catch(() => undefined);
      return next;
    },
  };
}

export function installTestLink(env: Env) {
  const states = new Map<string, ReturnType<typeof linkState>>();
  const links = new Map<string, RunnerPoolLink>();
  env.RUNNER_POOL_LINK = {
    idFromName,
    getByName(poolId: string) {
      let link = links.get(poolId);
      if (!link) {
        const state = states.get(poolId) ?? linkState(poolId);
        states.set(poolId, state);
        link = new RunnerPoolLink(state as never, env);
        links.set(poolId, link);
      }
      return link;
    },
  } as unknown as Env["RUNNER_POOL_LINK"];
  return () => links.clear();
}
