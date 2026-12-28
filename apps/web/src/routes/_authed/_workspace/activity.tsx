import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import {
  getActivity,
  getActivityOptions,
  type ActivityItem,
  type ActivityOptions,
  type ActivityPage,
} from "@/lib/activity";
import { authDisabled } from "@/lib/auth-client";
import { useLiveRefresh } from "@/lib/live-refresh";
import { cn } from "@/lib/utils";
import { getCheckSavings, type FreeCheckSavings } from "@/lib/usage";
import {
  type ActivitySearch,
  oneOf,
  TYPES,
  appliesTo,
  RANGES,
  text,
  RESULTS,
  toQuery,
  CLEARED,
} from "@/features/activity/search";
import {
  SavingsLink,
  LOG_GRID,
  JobRow,
  UnroutableRow,
  UnstartedMatrixRow,
  CheckRow,
  RetryRow,
  EventRow,
} from "@/features/activity/rows";
import { Filters } from "@/features/activity/filters";

// Fast enough that a push shows up within seconds, without a live connection.
const POLL_MS = 5_000;

// Drops the filters that don't fit the kind of event shown, so nothing hidden narrows the log.
function validateSearch(search: Record<string, unknown>): ActivitySearch {
  const type = oneOf(
    TYPES.map((option) => option.value),
    search.type,
  );
  const applies = appliesTo(type);
  return {
    type,
    days: oneOf(
      RANGES.map((range) => range.days),
      search.days,
    ),
    repo: applies.repo ? text(search.repo) : undefined,
    result: applies.result
      ? oneOf(
          RESULTS.map((result) => result.value),
          search.result,
        )
      : undefined,
    machine: applies.machine ? text(search.machine) : undefined,
  };
}

export const Route = createFileRoute("/_authed/_workspace/activity")({
  validateSearch,
  // The first load's log. New filters load it in the page (Log), keeping the rest of the page up.
  loader: ({ location }): Promise<ActivityPage> =>
    getActivity(toQuery(validateSearch(location.search))),
  shouldReload: ({ cause }) => cause !== "stay",
  component: ActivityRoute,
});

function ActivityRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [savings, setSavings] = useState<FreeCheckSavings | null>(null);
  const [options, setOptions] = useState<ActivityOptions>({ repositories: [], machines: [] });

  useEffect(() => {
    // The log works without either.
    getCheckSavings("30d")
      .then(setSavings)
      .catch(() => undefined);
    getActivityOptions()
      .then(setOptions)
      .catch(() => undefined);
  }, []);

  const update = (patch: ActivitySearch) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), resetScroll: false });
  const narrowed = Boolean(search.days || search.repo || search.result || search.machine);

  return (
    <section>
      <PageHeader
        title="Activity"
        action={savings && savings.checks > 0 && <SavingsLink savings={savings} />}
      >
        Routed jobs, optimized checks, machine events and member changes, newest first.
      </PageHeader>
      <div className="grid gap-3">
        <Filters search={search} options={options} narrowed={narrowed} onChange={update} />
        <SectionBoundary>
          <Log search={search} narrowed={narrowed} onClear={() => update(CLEARED)} />
        </SectionBoundary>
      </div>
    </section>
  );
}

// The log for the current filters: the loader's first page, then the newest page for each new set of
// filters, with the last list up (dimmed) until it's back.
function Log({
  search,
  narrowed,
  onClear,
}: {
  search: ActivitySearch;
  narrowed: boolean;
  onClear: () => void;
}) {
  const first = Route.useLoaderData();
  const [latest, setLatest] = useState(first);
  const [older, setOlder] = useState<ActivityItem[]>([]);
  // Where the next older page starts, once one has been loaded. Before that it's the newest page's.
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [switching, setSwitching] = useState(false);

  const { type, days, repo, result, machine } = search;
  const filters = JSON.stringify({ type, days, repo, result, machine });
  const currentFilters = useRef(filters);
  currentFilters.current = filters;
  // The newest page for these filters, or null when the filters changed before it came back.
  const fetchLatest = () =>
    getActivity(toQuery({ type, days, repo, result, machine })).then((page) =>
      currentFilters.current === filters ? page : null,
    );

  // New filters bring a new first page: start over from it.
  const loadedFor = useRef(filters);
  useEffect(() => {
    if (loadedFor.current === filters) return;
    loadedFor.current = filters;
    setSwitching(true);
    fetchLatest()
      .then((page) => {
        if (!page) return;
        setLatest(page);
        setOlder([]);
        setOlderCursor(null);
      })
      .catch(() => undefined) // Keep the last list; the live refresh below tries again.
      .finally(() => currentFilters.current === filters && setSwitching(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the filters string stands for its parts
  }, [filters]);

  // Refresh the newest page while someone is looking (paused while the tab is hidden or idle, see
  // lib/live-refresh.ts). Older pages don't change much, so they're left as loaded.
  useLiveRefresh(
    () => {
      setNow(Date.now());
      // Not while new filters' first page loads: that's the newest page already.
      if (switching) return;
      fetchLatest()
        .then((page) => page && setLatest(page))
        .catch(() => undefined); // Keep showing the last good page; the next tick retries.
    },
    { intervalMs: POLL_MS, enabled: !authDisabled },
  );

  const cursor = older.length ? olderCursor : latest.nextBefore;

  async function loadOlder() {
    if (cursor === null) return;
    setLoadingOlder(true);
    try {
      const page = await getActivity({ ...toQuery(search), before: cursor });
      setOlder((items) => [...items, ...page.items]);
      setOlderCursor(page.nextBefore);
    } finally {
      setLoadingOlder(false);
    }
  }

  const seen = new Set(latest.items.map((item) => item.id));
  const items = [...latest.items, ...older.filter((item) => !seen.has(item.id))];

  return (
    <div
      aria-busy={switching}
      className={cn("grid gap-3 transition-opacity", switching && "opacity-60")}
    >
      {items.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
          {narrowed ? (
            <>
              Nothing matches these filters.{" "}
              <button type="button" className="text-foreground underline" onClick={onClear}>
                Clear filters
              </button>
            </>
          ) : search.type === "check" ? (
            <>
              Nothing yet. Turn on an optimized check with{" "}
              <span className="font-mono text-foreground">relayrunner.yml</span> in a connected
              repo, and its check runs show up here.
            </>
          ) : search.type === "machine" ? (
            <>Nothing yet. Machines show up here when they enroll, connect or disconnect.</>
          ) : search.type === "member" ? (
            <>Nothing yet. Invites and new members show up here.</>
          ) : (
            <>
              Nothing yet. Add a{" "}
              <span className="font-mono text-foreground">relayrunner/actions</span> relay job to a
              workflow in a connected repo, push, and its jobs show up here.
            </>
          )}
        </p>
      ) : (
        <ul className={LOG_GRID}>
          {items.map((item) =>
            item.job ? (
              <JobRow key={item.id} job={item.job} now={now} />
            ) : item.type === "job.unroutable" ? (
              <UnroutableRow key={item.id} item={item} now={now} />
            ) : item.type === "job.matrix_unstarted" ? (
              <UnstartedMatrixRow key={item.id} item={item} now={now} />
            ) : item.type === "check.completed" ? (
              <CheckRow key={item.id} item={item} now={now} />
            ) : item.type === "job.retried" ? (
              <RetryRow key={item.id} item={item} now={now} />
            ) : (
              <EventRow key={item.id} item={item} now={now} />
            ),
          )}
        </ul>
      )}
      {cursor !== null && (
        <Button
          variant="outline"
          size="sm"
          className="justify-self-start"
          disabled={loadingOlder}
          onClick={() => void loadOlder()}
        >
          {loadingOlder ? "Loading…" : "Show older"}
        </Button>
      )}
    </div>
  );
}
