import { BILLING_PROVIDER_IDS, isSandboxProvider, providerPlans } from "@relayrunner/providers";
import { isFreeMinutesProvider } from "@relayrunner/runner-order";
import { skipToken, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeftIcon, FlaskConicalIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import { PageNotFound } from "@/components/page-message";
import { TrustLabel } from "@/components/provider-trust";
import { providerStyle, TILE } from "@/components/providers";
import { TimeRangePicker } from "@/components/range-picker";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import {
  ConnectionSettings,
  OtherAccountNotice,
  ReconnectBanner,
} from "@/features/provider/connection";
import { ConnectionFacts, useFacts } from "@/features/provider/facts";
import { ListPrices, Machines, machinesOf, Workflows } from "@/features/provider/machines";
import { Plans, ProviderLinks } from "@/features/provider/plans";
import { SetUp } from "@/features/provider/set-up";
import { loadProviderSetup, setupStatus, useProviderSetup } from "@/features/provider/setup";
import { Usage } from "@/features/provider/usage";
import { evaluationSizes } from "@/lib/evaluations";
import { freeMinutesQuery } from "@/lib/free-minutes";
import { usePageTitle } from "@/lib/page-title";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { USAGE_METRICS, type UsageMetric } from "@/lib/provider-trends";
import {
  getProviderReport,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
  type ProviderReport,
  reportCatalog,
} from "@/lib/providers";
import { Highlights, PlanCards, PriceGrid, Start } from "@/features/provider-proto/parts";
import {
  BarsCard,
  SystemPicker,
  TrendCard,
  usePlatform,
} from "@/features/provider-proto/performance";
import { loadPage, pageQuery, usePageReport } from "@/lib/query";
import { canManage } from "@/lib/roles";
import {
  optionParam,
  rangeSearch,
  type RangeSearch,
  textParam,
  unlessDefault,
  useSetSearch,
} from "@/lib/search-params";
import type { TimeRange } from "@/lib/time-range";
import { useFlag } from "@/lib/use-flag";
import { cn } from "@/lib/utils";

const rangeParams = rangeSearch(PROVIDER_RANGES, PROVIDER_DEFAULT_RANGE);
const { rangeOf, toSearch } = rangeParams;

type ProviderSearch = RangeSearch & {
  v?: "a" | "b" | "today";
  /** The connection's settings are open, in a panel over the page. */
  view?: "connection";
  chart?: UsageMetric;
  /** The user an agent's connect link was made for (the agents MCP server's connect_provider). */
  for?: string;
  /** What "Connect with <provider>" came back with, as `?boat=connected`, for the panel. */
  [outcome: string]: unknown;
};

const validateSearch = (search: Record<string, unknown>): ProviderSearch => ({
  v: search.v === "b" || search.v === "today" ? search.v : undefined,
  view: search.view === "connection" ? "connection" : undefined,
  ...rangeParams.validateSearch(search),
  chart: optionParam(search.chart, USAGE_METRICS),
  for: textParam(search.for),
  ...Object.fromEntries(
    BILLING_PROVIDER_IDS.flatMap((id) =>
      typeof search[id] === "string" ? [[id, search[id]]] : [],
    ),
  ),
});

// The widest range the page offers, to tell a provider nobody has used from a quiet month.
const WIDEST: TimeRange = "30d";

const providerQuery = (provider: string, range: TimeRange) =>
  pageQuery(["provider", provider, range], () => getProviderReport(provider, range));

export const Route = createFileRoute("/_authed/_workspace/providers/$provider")({
  validateSearch,
  loader: async ({ params, location, context }) => {
    // An unknown provider says so inside the app (ProviderPage). Throwing notFound() would show
    // it in place of the whole app, sidebar included.
    if (!isKnownProvider(params.provider)) return null;
    const search = validateSearch(location.search);
    const workspaceId = context.current.workspace.id;
    const [report] = await Promise.all([
      loadPage(providerQuery(params.provider, rangeOf(search))),
      loadProviderSetup(workspaceId, context.flags["provider-modal"]),
    ]);
    if (report.jobs > 0 || search.range) return { report, unused: false };
    // Nothing ran here this month: look back further before leading with how to start. Its steps
    // change size with the installed apps and the balance, so those load before the page shows.
    const balance = context.flags["provider-api"] && canManage(context.current.role);
    const [widest] = await Promise.all([
      loadPage(providerQuery(params.provider, WIDEST)),
      import("@/features/provider/facts").then((m) =>
        m.loadSetupFacts(workspaceId, params.provider, balance),
      ),
    ]);
    const unused = widest.jobs === 0;
    return { report, unused };
  },
  // A new range loads in the page, keeping the last one up meanwhile.
  shouldReload: ({ cause }) => cause !== "stay",
  component: ProviderPage,
});

// Keyed by provider, so moving to another provider's page starts from its own loaded report.
function ProviderPage() {
  const loaded = Route.useLoaderData();
  // Modal isn't released: its page is there only behind its flag.
  const modal = useFlag("provider-modal");
  if (!loaded || (loaded.report.provider === "modal" && !modal)) return <PageNotFound />;
  const { report, unused } = loaded;
  return <ProviderBody key={report.provider} first={report} unused={unused} modal={modal} />;
}

function ProviderBody({
  first,
  unused,
  modal,
}: {
  first: ProviderReport;
  unused: boolean;
  modal: boolean;
}) {
  const { provider } = first;
  const search = Route.useSearch();
  const range = rangeOf(search);
  const setSearch = useSetSearch<ProviderSearch>();
  const { report } = usePageReport(providerQuery(provider, range), first);
  const info = providerInfo(provider);
  usePageTitle(info.name);
  const { current, user } = Route.useRouteContext();
  const manager = canManage(current.role);
  const ran = report.jobs > 0 || !unused;
  // Jobs that ran there say its app is installed, without asking GitHub.
  const { setup, update, updateModal, reload } = useProviderSetup(current.workspace.id, {
    apps: !ran,
    modal,
  });
  const status = setup && setupStatus(setup, provider, ran);
  // Only the Connection panel shows these, and some come from the provider's own API, so the page
  // doesn't wait for them.
  const { data: freeMinutes } = useQuery(
    isFreeMinutesProvider(provider) && status?.account?.connected
      ? freeMinutesQuery(provider)
      : { queryKey: ["free-minutes", "none"], queryFn: skipToken },
  );
  const openConnection = () => setSearch({ view: "connection" });
  const facts = useFacts({
    provider,
    status,
    stepCount: setup?.steps.length ?? 0,
    keyConnected: setup?.modal?.connected ?? false,
    manager,
    onManage: openConnection,
  });
  // Nothing ran here in the widest range: lead with how to start instead of empty numbers.
  const [notSetUp] = useState(unused && (!!info.example || isSandboxProvider(provider)));
  const catalog = reportCatalog(report);
  // A sandbox provider bills by the second in the workspace's own account: no machine prices here.
  const machines = machinesOf(report, isSandboxProvider(provider) ? [] : catalog);
  // Hosted providers with a label per size can run a workflow as an evaluation.
  const evaluable = provider !== "github" && evaluationSizes(provider).length > 0;
  const { icon, tile } = providerStyle(provider);
  const v = search.v ?? "a";
  const proto = v !== "today";
  const bench = usePlatform(provider);
  const starting = proto && notSetUp;
  const start = (
    <Start
      provider={provider}
      facts={facts}
      manager={manager}
      onManage={openConnection}
      across={v === "b"}
    />
  );
  // Only before any job ran here: beside your own numbers, a benchmark reads as yours.
  const performance = starting && bench.systems.length > 0 && (
    <Section title="Benchmarks vs GitHub" aside={<SystemPicker {...bench} />}>
      {v === "b" ? (
        <BarsCard provider={provider} platform={bench.platform} />
      ) : (
        <TrendCard key={bench.platform} provider={provider} platform={bench.platform} />
      )}
    </Section>
  );

  return (
    <section className="@container/provider grid grid-cols-1 gap-8">
      <Link
        to="/providers"
        className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        Providers
      </Link>

      <header className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className={cn(TILE, "size-11 rounded-[10px] [&_svg]:scale-150", tile)}>{icon}</span>
          <div className="grid gap-1">
            <div className="flex items-center gap-3">
              <h1 className="text-2xl leading-tight font-bold tracking-[-0.01em]">{info.name}</h1>
              <span className="max-sm:hidden">
                <TrustLabel provider={info} />
              </span>
            </div>
            {proto && (
              <div className="max-sm:hidden">
                <Highlights provider={provider} catalog={catalog} />
              </div>
            )}
          </div>
        </div>
        {evaluable && manager && (
          <Button asChild variant="outline" className="shrink-0">
            <Link to="/providers/$provider/evaluate" params={{ provider }}>
              <FlaskConicalIcon />
              Evaluate
            </Link>
          </Button>
        )}
      </header>

      {proto && (
        <div className="-mt-4 sm:hidden">
          <Highlights provider={provider} catalog={catalog} />
        </div>
      )}

      <div className="grid items-start gap-x-12 gap-y-10 @min-[60rem]/provider:grid-cols-[minmax(0,1fr)_17rem]">
        <div className="grid min-w-0 gap-10">
          {status?.rejected && (
            <ReconnectBanner
              provider={provider}
              status={status}
              signIn={!!setup && (setup.signIn as string[]).includes(provider)}
              manager={manager}
            />
          )}
          {starting ? (
            <>
              {v === "b" ? (
                <Section title="Get started">{start}</Section>
              ) : (
                <div className="@min-[60rem]/provider:hidden">
                  <Section title="Get started">
                    <Start
                      provider={provider}
                      facts={facts}
                      manager={manager}
                      onManage={openConnection}
                      across
                    />
                  </Section>
                </div>
              )}
              {performance}
            </>
          ) : notSetUp ? (
            <Section title="Set up">
              <SetUp
                provider={provider}
                os={relayOs(catalog)}
                facts={facts}
                manager={manager}
                onManage={openConnection}
              />
            </Section>
          ) : (
            <Section
              title="Your usage"
              aside={
                <TimeRangePicker
                  {...PROVIDER_RANGES}
                  value={range}
                  onChange={(next) => setSearch(toSearch(next))}
                />
              }
            >
              {report.jobs > 0 ? (
                <Usage
                  report={report}
                  range={range}
                  metric={search.chart ?? USAGE_METRICS[0]}
                  onMetric={(chart) => setSearch({ chart: unlessDefault(chart, USAGE_METRICS[0]) })}
                />
              ) : (
                <p className="py-6 text-sm text-muted-foreground">No jobs in this range.</p>
              )}
            </Section>
          )}
          {machines.length > 0 && (
            <Section title="Machines">
              {starting ? <PriceGrid catalog={catalog} /> : <Machines machines={machines} />}
            </Section>
          )}
          {starting && providerPlans(provider) && (
            <Section title="Plans">
              <PlanCards provider={provider} />
            </Section>
          )}
          {/* Providers operators added have prices and no catalog. */}
          {!catalog.length && report.prices.length > 0 && (
            <Section title="Prices">
              <ListPrices prices={report.prices} />
            </Section>
          )}
          {report.workflows.length > 0 && (
            <Section title="Workflows">
              <Workflows workflows={report.workflows} />
            </Section>
          )}
        </div>

        <aside className="grid gap-6 text-sm @min-[60rem]/provider:sticky @min-[60rem]/provider:top-8">
          <SectionBoundary>
            {starting && v === "a" ? (
              <div className="grid gap-3 @max-[60rem]/provider:hidden">
                <div className="flex h-8 items-center justify-between">
                  <h2 className="font-semibold">Get started</h2>
                  <Button size="xs" variant="ghost" onClick={openConnection}>
                    Manage
                  </Button>
                </div>
                {start}
              </div>
            ) : (
              <ConnectionFacts facts={facts} onManage={openConnection} />
            )}
          </SectionBoundary>
          {!starting && <Plans provider={provider} />}
          <ProviderLinks provider={provider} />
        </aside>
      </div>

      <Sheet
        open={search.view === "connection"}
        // What a sign-in or an agent's link left in the URL goes with the panel it was for.
        onOpenChange={(open) =>
          setSearch({
            view: open ? "connection" : undefined,
            ...(!open && { for: undefined, [provider]: undefined }),
          })
        }
      >
        <SheetContent aria-describedby={undefined} className="sm:max-w-xl">
          <div className="grid gap-4 p-6">
            <SheetTitle>{info.name} connection</SheetTitle>
            {search.for && search.for !== user.id && <OtherAccountNotice />}
            <SectionBoundary>
              <ConnectionSettings
                workspaceId={current.workspace.id}
                provider={provider}
                setup={setup}
                freeMinutes={freeMinutes ?? null}
                ran={ran}
                manager={manager}
                account={current.installations[0]}
                onConnection={update}
                onModal={updateModal}
                onDisconnected={reload}
              />
            </SectionBoundary>
          </div>
        </SheetContent>
      </Sheet>
    </section>
  );
}

function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      <SectionBoundary>{children}</SectionBoundary>
    </section>
  );
}

/** The OS a relay job asks for to reach this provider: Linux, unless it only runs Mac or Windows. */
function relayOs(catalog: ReturnType<typeof reportCatalog>) {
  const platforms = new Set(catalog.map((group) => group.platform));
  if (!catalog.length || platforms.has("linux") || platforms.has("arm")) return "linux";
  return platforms.has("macos") ? "macos" : "windows";
}
