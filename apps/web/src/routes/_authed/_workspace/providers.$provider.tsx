import { BILLING_PROVIDER_IDS, isSandboxProvider } from "@relayrunner/providers";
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
import type { ProviderBenchmarks } from "@/features/provider/benchmarks";
import { BenchmarksCard, useBenchmarkSystem } from "@/features/provider/benchmarks-card";
import { ConnectionFacts, useFacts } from "@/features/provider/facts";
import { ListPrices, Machines, machinesOf, Workflows } from "@/features/provider/machines";
import { NextStep, onlyConnecting } from "@/features/provider/next-step";
import { Plans, ProviderLinks } from "@/features/provider/plans";
import { loadProviderSetup, setupStatus, useProviderSetup } from "@/features/provider/setup";
import { Usage } from "@/features/provider/usage";
import { evaluationSizes } from "@/lib/evaluations";
import { freeMinutesQuery } from "@/lib/free-minutes";
import { comparisons } from "@/lib/github-comparison";
import { usePageTitle } from "@/lib/page-title";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { providerHighlights } from "@/lib/provider-highlights";
import { USAGE_METRICS, type UsageMetric } from "@/lib/provider-trends";
import {
  getProviderReport,
  PROVIDER_DEFAULT_RANGE,
  PROVIDER_RANGES,
  type ProviderReport,
  reportCatalog,
} from "@/lib/providers";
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
  /** The connection's settings are open, in a panel over the page. */
  view?: "connection";
  chart?: UsageMetric;
  /** The user an agent's connect link was made for (the agents MCP server's connect_provider). */
  for?: string;
  /** What "Connect with <provider>" came back with, as `?boat=connected`, for the panel. */
  [outcome: string]: unknown;
};

const validateSearch = (search: Record<string, unknown>): ProviderSearch => ({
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
    if (report.jobs > 0 || search.range) return { report, unused: false, benchmarks: null };
    // Nothing ran here this month: look back further before leading with how to start. What to do
    // next depends on the installed apps and the balance, so those load before the page shows.
    const balance = context.flags["provider-api"] && canManage(context.current.role);
    const [widest, , benchmarks] = await Promise.all([
      loadPage(providerQuery(params.provider, WIDEST)),
      import("@/features/provider/facts").then((m) =>
        m.loadSetupFacts(workspaceId, params.provider, balance),
      ),
      // The public demo says nothing about a real provider but its list price (docs/demo.md).
      import.meta.env.DEMO
        ? null
        : import("@/features/provider/benchmarks").then((m) =>
            m.providerBenchmarks(params.provider),
          ),
    ]);
    return { report, unused: widest.jobs === 0, benchmarks };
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
  const { report, unused, benchmarks } = loaded;
  return (
    <ProviderBody
      key={report.provider}
      first={report}
      unused={unused}
      benchmarks={benchmarks}
      modal={modal}
    />
  );
}

function ProviderBody({
  first,
  unused,
  benchmarks,
  modal,
}: {
  first: ProviderReport;
  unused: boolean;
  benchmarks: ProviderBenchmarks | null;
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
  const [starting] = useState(unused && (!!info.example || isSandboxProvider(provider)));
  const catalog = reportCatalog(report);
  // A sandbox provider bills by the second in the workspace's own account: no machine prices here.
  const machines = machinesOf(report, isSandboxProvider(provider) ? [] : catalog);
  // Hosted providers with a label per size can run a workflow as an evaluation.
  const evaluable = provider !== "github" && evaluationSizes(provider).length > 0;
  const { icon, tile } = providerStyle(provider);
  const highlights = <Highlights facts={providerHighlights(provider, catalog)} />;
  const benchmark = useBenchmarkSystem(benchmarks);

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
            <div className="max-sm:hidden">{highlights}</div>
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

      {/* On a phone the facts take the whole width, under the name and the button. */}
      <div className="-mt-4 sm:hidden">{highlights}</div>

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
              <NextStep
                provider={provider}
                facts={facts}
                manager={manager}
                onManage={openConnection}
              />
              {/* Only before any job ran here: beside your own numbers, these would read as yours. */}
              {benchmarks && benchmark.system && (
                <Section title="Benchmarks vs GitHub" aside={benchmark.picker}>
                  <BenchmarksCard
                    key={benchmark.system.platform}
                    provider={provider}
                    system={benchmark.system}
                    source={benchmarks.source}
                    asOf={benchmarks.asOf}
                  />
                </Section>
              )}
            </>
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
              <Machines machines={machines} compare={starting ? comparisons(catalog) : undefined} />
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

        <aside className="grid gap-6 [&>:first-child]:border-t-0 [&>:first-child]:pt-0 text-sm @min-[60rem]/provider:sticky @min-[60rem]/provider:top-8">
          {!(starting && onlyConnecting(facts)) && (
            <SectionBoundary>
              <ConnectionFacts facts={facts} onManage={openConnection} />
            </SectionBoundary>
          )}
          <Plans provider={provider} />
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

/** What the provider offers, under its name. */
function Highlights({ facts }: { facts: string[] }) {
  if (!facts.length) return null;
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-ink-2">
      {facts.map((fact) => (
        <li key={fact}>{fact}</li>
      ))}
    </ul>
  );
}
