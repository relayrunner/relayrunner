import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { RAIL_HEADING, RAIL_LINE } from "@/components/rail-text";
import { readSpend } from "@/lib/balance";
import { balanceQuery, balanceText } from "@/lib/usage-methods";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PlusIcon, RotateCwIcon, Settings2Icon, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { RunnerLink } from "@/components/runner-link";
import { SectionBoundary } from "@/components/error-boundary";
import {
  NewRouter,
  type OrderPick,
  RouterMenu,
  RouterSettings,
  UnlinkRepo,
} from "@/components/router-menu";
import { RetrySettingsCard } from "@/components/retry-settings";
import { RunnerOrderEditor } from "@/components/runner-order-editor";
import { RouterWeekRail } from "@/components/router-week";
import { JobEstimates } from "@/components/job-estimates";
import { RouterUses } from "@/components/router-uses";
import { UseRouter } from "@/components/use-router";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { getActionsUsage, type AccountUsage } from "@/lib/actions-usage";
import { type AutoJob, type AutoJobs, getAutoJobs, setAutoJob, setAutoSize } from "@/lib/auto-jobs";
import { AUTO_SIZES } from "@relayrunner/providers";
import { activeKeys, type RunnerKey } from "@relayrunner/runner-order";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { listMachines, type Machine } from "@/lib/machines";
import { useProviderApps } from "@/lib/provider-apps";
import {
  getRouterSetup,
  getRunnerGroupCheck,
  type RouterSetup,
  type RunnerGroupCheck,
} from "@/lib/router-setup";
import { openRepos } from "@/lib/route-repo";
import {
  clearUnhealthyRunner,
  getProviderHealth,
  setSkipUnhealthy,
  type ProviderHealth,
  type UnhealthyRunner,
} from "@/lib/provider-health";
import { useLiveRefresh } from "@/lib/live-refresh";
import { canManage, isOperator } from "@/lib/roles";
import { cn } from "@/lib/utils";
import {
  getRouterConfigOrder,
  getRepoRunnerOrder,
  getRunnerOrder,
  type RouterConfigOrder,
  type RunnerOrderResponse,
} from "@/lib/runner-order";
import { textParam, useSetSearch } from "@/lib/search-params";
import { allFreeMinutesQuery } from "@/lib/free-minutes";
import { stepConnectionsQuery } from "@/lib/provider-connections";
import { useFlag } from "@/lib/use-flag";
import { usePageTitle } from "@/lib/page-title";
import { loadPage, pageQuery, queryClient } from "@/lib/query";
import { formatTime } from "@/lib/time-zone";
import { routerWeekQuery } from "@/lib/router-week";
import { getProviderSpend } from "@/lib/provider-spend";

// `?repo=owner/name` shows and edits the order that repo's jobs walk instead of the workspace's: its
// router's, or its own. `?router=lite` shows that of the router relays ask for with `router: lite`.
type RouterSearch = { repo?: string; router?: string };

// A repo's order, its own or the workspace's it follows. A repo that isn't in the workspace (an old
// link) answers null, and the page shows the workspace's order.
const repoOrderQuery = (workspaceId: string, repo: string) =>
  pageQuery(["runner-order", workspaceId, repo], () =>
    getRepoRunnerOrder(workspaceId, repo).catch(() => null),
  );

// A router config's order. One removed since (an old link) answers null, and the page shows the workspace's.
const routerConfigQuery = (workspaceId: string, name: string) =>
  pageQuery(["runner-order", workspaceId, "router", name], () =>
    getRouterConfigOrder(workspaceId, name).catch(() => null),
  );

// An empty router that isn't saved yet.
const DRAFT = { scope: "router", isDefault: false, canEdit: true } as const;

const validateSearch = (search: Record<string, unknown>): RouterSearch => {
  const router = textParam(search.router);
  return router ? { router } : { repo: textParam(search.repo) };
};

export const Route = createFileRoute("/_authed/_workspace/router")({
  validateSearch,
  loader: async ({ context, location }) => {
    // Runner status isn't awaited here: a runner added from GitHub reads its status from GitHub,
    // so the page loads first and the Self-hosted step's badge fills in after (RouterPage).
    // Free minutes aren't either: Groundbox's are read from its API, so they fill in after.
    void queryClient.prefetchQuery(allFreeMinutesQuery);
    const workspaceId = context.current.workspace.id;
    const { repo, router } = validateSearch(location.search);
    void queryClient.prefetchQuery(routerWeekQuery(workspaceId, { repo, router }));
    const [workspaceOrder, , accounts, spend] = await Promise.all([
      getRunnerOrder(workspaceId),
      // Fills the cache for the first load: picking another repo reads its order in the page.
      repo
        ? loadPage(repoOrderQuery(workspaceId, repo))
        : router
          ? loadPage(routerConfigQuery(workspaceId, router))
          : null,
      // The minutes only explain the GitHub step's limit, so the page still loads without them.
      getActionsUsage()
        .then((usage) => usage.accounts)
        .catch((): AccountUsage[] => []),
      // And this month's spend per provider, for the spend caps' bars.
      getProviderSpend().catch(() => null),
    ]);
    return {
      workspaceOrder,
      machines: null as Machine[] | null,
      accounts,
      spend,
    };
  },
  // Picking a repo changes only the order and its jobs, so the rest of the page stays as it is.
  shouldReload: ({ cause }) => cause !== "stay",
  component: RouterPage,
});

// Where jobs go: the runner order. The runners themselves live on the Runners page.
function RouterPage() {
  const loaded = Route.useLoaderData();
  // Blacksmith's and Groundbox's free minutes, for their steps' limits.
  const freeMinutes = useQuery(allFreeMinutesQuery).data;
  // What the providers' connections change about their steps.
  const connections = useQuery(stepConnectionsQuery).data;
  const { current, user } = Route.useRouteContext();
  // Owners and admins change the order (#134); members read it. The API refuses a member's save.
  const editable = canManage(current.role);
  // The rail and the steps' low-balance warnings share the same read.
  const apiOn = useFlag("provider-api");
  const canReadBalance = apiOn && editable;
  const { data: funds } = useQuery({ ...balanceQuery, enabled: canReadBalance });
  const balance = canReadBalance ? funds : undefined;
  // What the balance paid each provider this month, for the Balance step.
  const { data: paid } = useQuery({
    queryKey: ["balance-spend"],
    queryFn: () => readSpend().catch(() => null),
    enabled: canReadBalance,
  });
  const { workspaceOrder } = loaded;
  const ownOrders = workspaceOrder.ownOrders ?? [];
  // A repo with an order of its own that isn't a router yet.
  const ownRepos = ownOrders.filter((own) => !own.router).map((own) => own.repository);
  const routers = workspaceOrder.routerConfigs ?? [];
  // An empty router just named in New router. Saving its first runner creates it.
  const [draft, setDraft] = useState<string | null>(null);
  // What's on show. A router or a repo's own order that's gone (an old link) shows Default.
  const search = Route.useSearch();
  // A link with a router's old name shows the router, and so does one with a repo that's on it.
  const asked =
    search.router ?? ownOrders.find(({ repository }) => repository === search.repo)?.router;
  const found = routers.find(
    ({ name, oldNames = [] }) => !!asked && [name, ...oldNames].includes(asked),
  );
  const saved = !!found;
  const drafted = !saved && !!draft && search.router === draft;
  const routerName = found?.name ?? (drafted ? draft : undefined);
  const repo = ownRepos.find((name) => name === search.repo);
  // The repos whose jobs use the router on show when their workflow names none.
  const linked = routerName
    ? ownOrders.filter((own) => own.router === routerName).map((own) => own.repository)
    : [];
  // Another one's order loads with the last one still up.
  const repoQuery = useQuery({
    ...repoOrderQuery(current.workspace.id, repo ?? ""),
    enabled: !!repo,
    placeholderData: keepPreviousData,
  });
  const routerQuery = useQuery({
    ...routerConfigQuery(current.workspace.id, routerName ?? ""),
    enabled: saved,
    placeholderData: keepPreviousData,
  });
  const repoOrder = repo ? (repoQuery.data ?? null) : null;
  const routerOrder: RouterConfigOrder | null = drafted
    ? { order: { steps: [] }, version: "new", name: draft, ...DRAFT }
    : saved
      ? (routerQuery.data ?? null)
      : null;
  const switching =
    (!!repo && (repoQuery.isPlaceholderData || repoQuery.isPending)) ||
    (saved && (routerQuery.isPlaceholderData || routerQuery.isPending));
  const setSearch = useSetSearch<RouterSearch>();
  const picked: OrderPick = { repo, router: routerName };
  const pickOrder = (next: OrderPick) => setSearch({ repo: next.repo, router: next.router });
  const orderEditable = routerOrder?.canEdit ?? repoOrder?.canEdit ?? editable;
  const title = routerName ?? repo;
  usePageTitle(title ? `${title} · Router` : "Router");
  // The order on show: a router config's, the repo's, or the workspace's.
  const shown = routerOrder ?? repoOrder ?? workspaceOrder;
  // The machines' live status, for the Self-hosted step's badge. Null until it arrives.
  const [machines, setMachines] = useState<Machine[] | null>(loaded.machines);
  useEffect(() => {
    if (loaded.machines) return;
    let live = true;
    listMachines().then(
      ({ machines }) => live && setMachines(machines),
      // Without it the badge stays off; the order itself is still right.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [loaded.machines]);

  const health = useProviderHealth(current.workspace.id);
  const installedApps = useProviderApps(current.workspace.id);
  const setup = useRouterSetup(current.workspace.id);
  const auto = useAutoJobs(current.workspace.id);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  // The runners a job can try first (the saved order's), and the rest shown as unavailable.
  const steps = activeKeys(shown.order);
  const installed: RunnerKey[] = ["machine", "github", ...(installedApps ?? [])];

  return (
    <section>
      <header className="mb-6 flex items-center justify-between gap-3">
        <h1 className="min-w-0 text-[21px] leading-tight font-bold tracking-[-0.01em]">
          <RouterMenu
            routers={routers}
            repos={ownRepos}
            picked={picked}
            defaultOrder={workspaceOrder.order}
            onPick={pickOrder}
          />
        </h1>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)}>
            <Settings2Icon aria-hidden />
            <span className="max-sm:sr-only">Settings</span>
          </Button>
          {editable && (
            <Button size="sm" onClick={() => setCreating(true)}>
              <PlusIcon aria-hidden />
              New router
            </Button>
          )}
        </div>
      </header>
      {creating && (
        <NewRouter
          workspaceId={current.workspace.id}
          defaultOrder={workspaceOrder.order}
          taken={routers}
          onClose={() => setCreating(false)}
          onMade={(name, empty) => {
            setCreating(false);
            setDraft(empty ? name : null);
            pickOrder({ router: name });
          }}
        />
      )}
      <div className="grid gap-4">
        <SectionBoundary>
          <UnhealthyRunners health={health} editable={editable} />
        </SectionBoundary>
        <SectionBoundary>
          <RunnerOrderEditor
            // The page can first show cached data, then fresh: remount when the saved order changes.
            key={`${routerOrder?.name}:${repoOrder?.repository}:${shown.version}`}
            workspaceId={current.workspace.id}
            repo={repoOrder?.repository}
            name={routerOrder?.name}
            switching={switching}
            order={shown.order}
            version={shown.version}
            isDefault={shown.isDefault}
            editable={orderEditable}
            machines={machines}
            accounts={loaded.accounts}
            freeMinutes={freeMinutes}
            rejectedTokens={connections?.rejected}
            oneJobProviders={connections?.oneJob}
            balanceLow={!!balance && balance.spendableMicros <= 0}
            balanceSpend={
              paid &&
              Object.fromEntries(
                paid.rows
                  .filter((row) => row.method === "balance")
                  .map((row) => [row.provider, row.costMicros]),
              )
            }
            installedApps={installedApps}
            spend={loaded.spend}
            waits={health.health?.waits}
            methods={apiOn}
            operator={isOperator(user)}
            below={
              !drafted && (
                <div className="grid gap-4">
                  <SectionBoundary>
                    <RouterUse
                      key={`${repo}:${routerName}`}
                      workspaceId={current.workspace.id}
                      repo={repo}
                      router={routerName}
                      setup={setup}
                      auto={auto}
                      steps={steps}
                      installed={installed}
                      linked={linked}
                      order={shown.order}
                      defaultOrder={workspaceOrder.order}
                      editable={editable}
                      onUnlinked={() => pickOrder({ router: routerName })}
                    />
                  </SectionBoundary>
                  <SectionBoundary>
                    <JobEstimates
                      workspaceId={current.workspace.id}
                      pick={{ repo, router: routerName }}
                      steps={steps}
                      switching={switching}
                    />
                  </SectionBoundary>
                </div>
              )
            }
            aside={
              !drafted && (
                <SectionBoundary>
                  <RouterWeekRail
                    workspaceId={current.workspace.id}
                    repo={repo}
                    router={routerName}
                  >
                    {balance && <BalanceCard balanceMicros={balance.balanceMicros} />}
                  </RouterWeekRail>
                </SectionBoundary>
              )
            }
          />
        </SectionBoundary>
      </div>
      <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
        <SheetContent aria-describedby={undefined} className="sm:max-w-md">
          <div className="grid gap-4 px-5 py-5 sm:px-6">
            <SheetTitle>Router settings</SheetTitle>
            {title && !drafted && orderEditable && (
              <>
                <h3 className="text-sm font-medium break-words text-muted-foreground">{title}</h3>
                <RouterSettings
                  key={title}
                  workspaceId={current.workspace.id}
                  picked={picked}
                  routers={routers}
                  linked={linked}
                  onRenamed={(name) => pickOrder({ router: name })}
                  onRemoved={() => {
                    setSettingsOpen(false);
                    pickOrder({});
                  }}
                />
              </>
            )}
            <h3 className="mt-2 text-sm font-medium text-muted-foreground first-of-type:mt-0">
              All routers
            </h3>
            {!editable && (
              <p className="text-sm text-muted-foreground">Owners and admins can change these.</p>
            )}
            <SectionBoundary>
              <SkipUnhealthyToggle health={health} editable={editable} />
            </SectionBoundary>
            <SectionBoundary>
              <AutoSizeSetting auto={auto} editable={editable} />
            </SectionBoundary>
            <SectionBoundary>
              <RetrySettingsCard workspaceId={current.workspace.id} editable={editable} />
            </SectionBoundary>
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}

/** In the rail: the balance that pays for Balance steps, and where to add to it. */
function BalanceCard({ balanceMicros }: { balanceMicros: number }) {
  return (
    <section aria-label="Balance" className="grid gap-1.5">
      <h2 className={RAIL_HEADING}>Balance</h2>
      <p className={RAIL_LINE}>
        <span className="truncate">{balanceText(balanceMicros)}</span>
        <Link to="/billing" className="text-sm text-go hover:text-go-hover">
          Add funds
        </Link>
      </p>
    </section>
  );
}

const clock = (at: number) => formatTime(at, { hour: "numeric", minute: "2-digit" });

type HealthState = ReturnType<typeof useProviderHealth>;

// Whether the Router skips hosted runner types that stop picking up jobs, and the ones it skips now.
// Null until it loads, and when it can't be read: the page still works without it.
function useProviderHealth(workspaceId: string) {
  const [health, setHealth] = useState<ProviderHealth | null>(null);
  useEffect(() => {
    let live = true;
    // In the dev preview, `?sample=unhealthy` shows one skipped runner type (lib/sample).
    getProviderHealth(workspaceId).then(
      (loaded) => live && setHealth(loaded),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);

  async function tryAgain(runner: UnhealthyRunner) {
    await clearUnhealthyRunner(workspaceId, runner);
    setHealth((h) => h && { ...h, unhealthy: h.unhealthy.filter((r) => r !== runner) });
  }

  async function setEnabled(enabled: boolean) {
    await setSkipUnhealthy(workspaceId, enabled);
    setHealth((h) => h && { ...h, enabled });
  }

  return { health, tryAgain, setEnabled };
}

// Hosted runner types the Router is skipping because their last jobs didn't start, each with
// "Try again now". Nothing when every one is healthy or skipping is off.
function UnhealthyRunners({ health: state, editable }: { health: HealthState; editable: boolean }) {
  const [clearing, setClearing] = useState<UnhealthyRunner | null>(null);
  const { health, tryAgain } = state;
  if (!health?.enabled || health.unhealthy.length === 0) return null;

  async function clear(runner: UnhealthyRunner) {
    setClearing(runner);
    try {
      await tryAgain(runner);
    } finally {
      setClearing(null);
    }
  }

  return (
    <ul className="grid gap-2" aria-label="Skipped runners">
      {health.unhealthy.map((runner) => (
        <li
          key={`${runner.key}:${runner.label}`}
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-4 py-3 text-sm"
        >
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
          <p className="min-w-0 flex-1">
            <span className="font-medium">
              Skipping{" "}
              <RunnerLink
                runner={{
                  key: `${runner.key}:${runner.label}`,
                  label: runner.label,
                }}
              />
              .
            </span>{" "}
            <span className="text-muted-foreground">
              The last {runner.misses} jobs on it didn't start.{" "}
              {runner.retryAt > Date.now()
                ? `The Router tries it again at ${clock(runner.retryAt)}.`
                : "The Router sends it the next job to see if it's back."}
            </span>
          </p>
          {editable && (
            <Button
              size="sm"
              variant="outline"
              disabled={clearing === runner}
              onClick={() => void clear(runner)}
            >
              <RotateCwIcon aria-hidden />
              Try again now
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

// The workspace's switch for skipping runner types that stop picking up jobs. Saves on change.
function SkipUnhealthyToggle({
  health: state,
  editable,
}: {
  health: HealthState;
  editable: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const { health, setEnabled } = state;
  if (!health) return null;

  async function toggle(enabled: boolean) {
    setSaving(true);
    setFailed(false);
    try {
      await setEnabled(enabled);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <label
      className={cn("flex gap-3 rounded-xl border px-4 py-3 text-sm", editable && "cursor-pointer")}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-[var(--color-go)]"
        checked={health.enabled}
        disabled={!editable || saving}
        onChange={(event) => void toggle(event.target.checked)}
      />
      <span className="grid gap-1">
        <span className="font-medium">Skip runners that stop picking up jobs</span>
        <span className="text-muted-foreground">
          When 3 jobs in a row on a hosted provider's runner wait 10 minutes or fail in setup, or a
          machine's jobs keep failing in setup (such as with a full disk), the Router sends jobs to
          the next step until that runner works again. Turn this off to keep sending jobs there.
        </span>
        {failed && <span className="text-destructive">Couldn't save. Try again.</span>}
      </span>
    </label>
  );
}

// What uses the order on show, and the panel that puts more jobs on it: open from the start while
// nothing uses it yet.
function RouterUse({
  workspaceId,
  repo,
  router,
  setup,
  auto,
  steps,
  installed,
  linked,
  order,
  defaultOrder,
  editable,
  onUnlinked,
}: {
  workspaceId: string;
  repo?: string;
  router?: string;
  setup: RouterSetup | null;
  auto: ReturnType<typeof useAutoJobs>;
  steps: RunnerKey[];
  installed: RunnerKey[];
  /** The repos whose jobs use this router when their workflow names none. */
  linked: string[];
  order: RunnerOrderResponse["order"];
  defaultOrder: RunnerOrderResponse["order"];
  editable: boolean;
  onUnlinked: () => void;
}) {
  // The rail reads the same week.
  const { data: week, refetch } = useQuery(routerWeekQuery(workspaceId, { repo, router }));
  const [opened, setOpened] = useState(false);
  const [unlinking, setUnlinking] = useState<string | null>(null);
  // How many jobs used the order when the panel last copied something. Until there are more, the week
  // reloads every 20 seconds, to catch the first run.
  const [jobsAtCopy, setJobsAtCopy] = useState<number | null>(null);
  const jobs =
    week?.uses.reduce((sum, use) => sum + use.jobs.filter((job) => !job.unnamed).length, 0) ?? 0;
  const waiting = jobsAtCopy !== null && jobs <= jobsAtCopy;
  useLiveRefresh(() => void refetch(), { intervalMs: 20_000, enabled: waiting });

  const autoJobs = auto.jobs?.jobs;
  const repos = useMemo(
    () =>
      setup && autoJobs && week
        ? openRepos(setup, autoJobs, week.uses, router)
            .filter(({ name }) => !repo || name === repo)
            // A linked repo's jobs are already on the router, and only have to name it.
            .toSorted((a, b) => Number(linked.includes(b.name)) - Number(linked.includes(a.name)))
        : [],
    [setup, autoJobs, week, router, repo, linked],
  );
  const unused = week?.uses.length === 0;
  const panel = repos.length > 0 && (opened || unused);
  const groupCheck = useRunnerGroupCheck(workspaceId, panel);

  return (
    <div className="grid min-w-0 gap-4">
      {panel && (
        <UseRouter
          repos={repos}
          router={router}
          groupCheck={groupCheck}
          accessUrl={setup?.accessUrl ?? null}
          waiting={waiting}
          onCopied={() => setJobsAtCopy(jobs)}
          onClose={unused ? undefined : () => setOpened(false)}
        />
      )}
      <RouterUses
        week={week}
        jobs={autoJobs ?? []}
        steps={steps}
        installed={installed}
        onChange={auto.setJob}
        onUse={repos.length > 0 && !panel ? () => setOpened(true) : null}
        linked={linked}
        onUnlink={editable ? setUnlinking : null}
      />
      {unlinking && router && (
        <UnlinkRepo
          workspaceId={workspaceId}
          repo={unlinking}
          router={router}
          order={order}
          defaultOrder={defaultOrder}
          jobs={(week?.uses ?? [])
            .filter((use) => use.repository === unlinking)
            .flatMap(({ workflow, file, jobs: each }) =>
              each
                .filter((job) => job.unnamed)
                .map(({ name, runs }) => ({
                  key: `${workflow}:${name}`,
                  name,
                  workflow: file ?? workflow,
                  runs,
                })),
            )}
          onClose={() => setUnlinking(null)}
          onUnlinked={onUnlinked}
        />
      )}
    </div>
  );
}

// Recent workflows and their jobs, and the repos the App sees. Null until it loads, and when it can't
// be read: the page still works without it.
function useRouterSetup(workspaceId: string) {
  const [setup, setSetup] = useState<RouterSetup | null>(null);
  useEffect(() => {
    let live = true;
    getRouterSetup(workspaceId).then(
      (loaded) => live && setSetup(loaded),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);
  return setup;
}

// The repos the org's Default runner group leaves out, read from GitHub the first time "Use this
// router" shows. Null until then, for a personal account, and when GitHub can't be read.
function useRunnerGroupCheck(workspaceId: string, open: boolean) {
  const [check, setCheck] = useState<RunnerGroupCheck | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (!open || asked.current) return;
    asked.current = true;
    getRunnerGroupCheck(workspaceId).then(setCheck, () => undefined);
  }, [workspaceId, open]);
  return check;
}

// The workspace's auto jobs (a relay set to `auto`) and their default size. Null until they load,
// and when they can't be read: the page still works without them. Changes save as they're made.
function useAutoJobs(workspaceId: string) {
  const [jobs, setJobs] = useState<AutoJobs | null>(null);
  useEffect(() => {
    let live = true;
    getAutoJobs(workspaceId).then(
      (loaded) => live && setJobs(loaded),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);

  async function setJob(job: AutoJob, setting: Pick<AutoJob, "size" | "first">) {
    const update = (value: Pick<AutoJob, "size" | "first">) =>
      setJobs(
        (j) =>
          j && {
            ...j,
            jobs: j.jobs.map((each) => (each.id === job.id ? { ...each, ...value } : each)),
          },
      );
    update(setting);
    try {
      await setAutoJob(workspaceId, job.id, setting);
    } catch {
      update(job);
    }
  }

  async function setSize(size: number) {
    await setAutoSize(workspaceId, size);
    setJobs((j) => j && { ...j, size });
  }

  return { jobs, setJob, setSize };
}

// The size auto jobs get when nobody picked one for the job. Saves on change.
function AutoSizeSetting({
  auto,
  editable,
}: {
  auto: ReturnType<typeof useAutoJobs>;
  editable: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (!auto.jobs) return null;
  return (
    <div className="grid gap-2 rounded-xl border px-4 py-3 text-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">Default size</span>
        <Select
          value={String(auto.jobs.size)}
          disabled={!editable}
          onValueChange={(value) => {
            setFailed(false);
            auto.setSize(Number(value)).catch(() => setFailed(true));
          }}
        >
          <SelectTrigger size="sm" aria-label="Default size">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {AUTO_SIZES.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size} vCPU
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <span className="text-muted-foreground">
        The size jobs get when their relay says <code className="font-mono">auto</code> and you
        haven't picked one for the job under Used by. A provider without that size gets the next
        size up, or is skipped.
      </span>
      {failed && <span className="text-destructive">Couldn't save. Try again.</span>}
    </div>
  );
}
