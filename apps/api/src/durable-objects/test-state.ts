// A fake Durable Object context for the tests of the objects here: a storage map, the alarm it
// holds, and the stored data, so a test can read what the object wrote.
export function memoryState() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const clone = <T>(value: T): T => structuredClone(value);
  const storage = {
    // A list of keys answers a map of the ones that are set, as Durable Object storage does.
    get: async (key: string | string[]) =>
      typeof key === "string"
        ? clone(data.get(key))
        : new Map(key.filter((k) => data.has(k)).map((k) => [k, clone(data.get(k))])),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") data.set(key, clone(value));
      else for (const [k, v] of Object.entries(key)) data.set(k, clone(v));
    },
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) data.delete(key);
    },
    list: async ({ prefix = "", limit = Infinity }: { prefix?: string; limit?: number } = {}) =>
      new Map(
        [...data]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, limit)
          .map(([key, value]) => [key, clone(value)]),
      ),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    deleteAll: async () => data.clear(),
  };
  return {
    data,
    alarm: () => alarm,
    ctx: {
      storage,
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      // Background work, such as an auto top-up check, runs on without being waited for.
      waitUntil: (promise: Promise<unknown>) => void promise,
    },
  };
}
