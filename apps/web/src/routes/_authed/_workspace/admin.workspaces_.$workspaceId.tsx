import { providerName } from "@relayrunner/providers";
import { machineStepLabel, stepNotes } from "@relayrunner/runner-order";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { GrantCreditDialog } from "@/components/admin-grant-credit-dialog";
import { Count } from "@/components/count";
import { monthName, PlanMeters, planDetails, planTitle } from "@/components/plan-usage";
import { ProviderMark } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { StatTile } from "@/components/stat-tile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChartContainer, ChartTooltip } from "@/components/ui/chart";
import { UserAvatar, WorkspaceMark } from "@/components/workspace-menu";
import {
  type AdminBalance,
  type AdminRouter,
  type AdminWorkspaceDetail,
  getAdminWorkspace,
  getWorkspaceBalance,
  getWorkspaceJobs,
  getWorkspaceRateLimit,
  type JobsOverTime,
  type RateBucket,
  type WorkspaceRange,
  type WorkspaceRateLimit,
} from "@/lib/admin-workspace";
import { timeAgo } from "@/lib/activity";
import { api } from "@/lib/api";
import { providerColors } from "@/lib/provider-colors";
import { shortDate, zoneFormat } from "@/lib/time-zone";
import { cn, exact } from "@/lib/utils";
import type { PlanUsage } from "@relayrunner/api-types";

// Operator admin, behind Cloudflare Access and an operator session (apps/api/src/routes/admin.ts).
export const Route = createFileRoute("/_authed/_workspace/admin/workspaces_/$workspaceId")({
  loader: async ({ params }) => {
    const [workspace, jobs] = await Promise.all([
      getAdminWorkspace(params.workspaceId),
      getWorkspaceJobs(params.workspaceId, "7d"),
    ]);
    return { workspace, jobs };
  },
  component: WorkspacePage,
});

const NOT_ROUTED = { label: "Not routed", color: "var(--rr-del)" } as const;

/** A runner order key's name: "Own machines" for the workspace's machines, else the provider's. */
const stepName = (key: string) => (key === "machine" ? "Own machines" : providerName(key));

function WorkspacePage() {
  const { workspace, jobs: firstJobs } = Route.useLoaderData();
  const [jobs, setJobs] = useState(firstJobs);
  const [limits, setLimits] = useState<WorkspaceRateLimit | "loading" | "error">("loading");
  const [plan, setPlan] = useState<PlanUsage | "loading" | "error">("loading");
  const [balance, setBalance] = useState<AdminBalance | "loading" | "error">("loading");
  const [granting, setGranting] = useState(false);

  function readBalance() {
    getWorkspaceBalance(workspace.id).then(setBalance, () => setBalance("error"));
  }

  useEffect(() => {
    let live = true;
    getWorkspaceRateLimit(workspace.id).then(
      (next) => live && setLimits(next),
      () => live && setLimits("error"),
    );
    // Fetched here, not from lib/admin-workspace, which the loader puts in the first load.
    api<PlanUsage>(`/admin/workspaces/${encodeURIComponent(workspace.id)}/plan`).then(
      (next) => live && setPlan(next),
      () => live && setPlan("error"),
    );
    getWorkspaceBalance(workspace.id).then(
      (next) => live && setBalance(next),
      () => live && setBalance("error"),
    );
    return () => {
      live = false;
    };
  }, [workspace.id]);

  function chooseRange(range: WorkspaceRange) {
    getWorkspaceJobs(workspace.id, range)
      .then(setJobs)
      .catch(() => undefined);
  }

  const online = workspace.machines.filter((m) => m.online).length;

  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-6">
      <Header workspace={workspace} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label="Routed"
          value={<Count value={jobs.totals.routed} />}
          detail={rangeText(jobs.range)}
        />
        <StatTile
          label="Not routed"
          value={<Count value={jobs.totals.notRouted} />}
          detail={share(jobs.totals.notRouted, jobs.totals.routed + jobs.totals.notRouted)}
        />
        <StatTile
          label="Machines online"
          value={`${online} of ${workspace.machines.length}`}
          detail={`${workspace.members.length} members`}
        />
        <StatTile
          label="GitHub API left"
          value={typeof limits === "object" && limits.core ? exact(limits.core.remaining) : "–"}
          detail={
            typeof limits === "object" && limits.core
              ? `of ${exact(limits.core.limit)} · ${resetsIn(limits.core.reset)}`
              : "this hour"
          }
        />
      </div>
      <JobsCard jobs={jobs} onRange={chooseRange} />
      {workspace.routers && <RoutersCard routers={workspace.routers} />}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
        <PlanCard plan={plan} />
        <BalanceCard balance={balance} onGrant={() => setGranting(true)} />
        <RateLimitCard limits={limits} />
        <MembersCard workspace={workspace} />
      </div>
      <GrantCreditDialog
        workspaceId={workspace.id}
        open={granting}
        onOpenChange={setGranting}
        onGranted={readBalance}
      />
      <MachinesCard workspace={workspace} />
    </section>
  );
}

function Header({ workspace }: { workspace: AdminWorkspaceDetail }) {
  return (
    <header className="grid gap-3">
      <Link
        to="/admin/workspaces"
        className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon className="size-3.5" />
        Workspaces
      </Link>
      <div className="flex flex-wrap items-center gap-3">
        <WorkspaceMark name={workspace.name} logo={workspace.logo} className="size-9 text-base" />
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-[21px] leading-tight font-bold tracking-[-0.01em]">
            {workspace.name}
          </h1>
          <p className="text-sm text-muted-foreground">
            {workspace.githubAccount && (
              <a
                href={`https://github.com/${workspace.githubAccount}`}
                className="hover:text-foreground hover:underline"
              >
                github.com/{workspace.githubAccount}
              </a>
            )}
            {" · "}Created {shortDate(new Date(workspace.createdAt).getTime())}
            {" · "}
            <span className="font-mono text-xs">{workspace.id}</span>
          </p>
        </div>
      </div>
    </header>
  );
}

function Section({
  title,
  action,
  children,
  className,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("gap-4 px-5 py-5", className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </Card>
  );
}

const RANGE_OPTIONS = [
  { value: "24h" as const, label: "24h" },
  { value: "7d" as const, label: "7d" },
  { value: "30d" as const, label: "30d" },
];

function JobsCard({
  jobs,
  onRange,
}: {
  jobs: JobsOverTime;
  onRange: (range: WorkspaceRange) => void;
}) {
  type Row = JobsOverTime["buckets"][0];
  const data = jobs.buckets.map((b) => ({ ...b }));
  // Biggest provider at the bottom of the stack, not routed on top.
  const steps = jobs.providers.map((p) => p.provider);
  const colors = providerColors(steps);
  const series = [
    ...steps.map((key) => ({
      key,
      label: stepName(key),
      color: colors.get(key)!,
      value: (row: Row) => row.providers[key] ?? 0,
    })),
    { key: "notRouted", ...NOT_ROUTED, value: (row: Row) => row.notRouted },
  ];
  // One label a day on the 7-day chart, at the first bucket of each day.
  const dayStarts =
    jobs.range === "7d"
      ? jobs.buckets
          .filter((b, i) => i > 0 && shortDate(b.start) !== shortDate(jobs.buckets[i - 1]!.start))
          .map((b) => b.start)
      : undefined;
  const tick = (start: number) =>
    jobs.bucketMs >= 86_400_000 || jobs.range === "7d"
      ? shortDate(start)
      : zoneFormat({ hour: "numeric" }).format(start);
  return (
    <Section
      title="Jobs"
      action={
        <OptionPicker label="Range" options={RANGE_OPTIONS} value={jobs.range} onChange={onRange} />
      }
    >
      <ChartContainer
        config={Object.fromEntries(series.map((s) => [s.key, { label: s.label }]))}
        className="aspect-auto h-56 w-full"
      >
        <AreaChart data={data} margin={{ top: 4, right: 4, left: -16, bottom: 0 }}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="start"
            tickLine={false}
            axisLine={false}
            tickFormatter={tick}
            ticks={dayStarts}
            minTickGap={24}
            className="font-mono"
          />
          <YAxis tickLine={false} axisLine={false} allowDecimals={false} width={48} />
          <ChartTooltip
            content={({ active, payload }) => {
              const row = active ? (payload?.[0]?.payload as Row) : null;
              if (!row) return null;
              const shown = series.filter((s) => s.value(row) > 0);
              return (
                <div className="grid min-w-44 gap-0.5 rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-md">
                  <p className="font-medium">{bucketTitle(row.start, jobs)}</p>
                  <p className="flex items-center font-medium">
                    Total
                    <span className="ml-auto pl-3 tabular-nums">
                      {exact(row.routed + row.notRouted)}
                    </span>
                  </p>
                  {shown.map((s) => (
                    <p key={s.key} className="flex items-center gap-1.5 text-muted-foreground">
                      <span className="size-2 rounded-sm" style={{ background: s.color }} />
                      {s.label}
                      <span className="ml-auto pl-3 font-medium text-foreground tabular-nums">
                        {exact(s.value(row))}
                      </span>
                    </p>
                  ))}
                </div>
              );
            }}
          />
          {series.map((s) => (
            <Area
              key={s.key}
              type="monotone"
              dataKey={s.value}
              name={s.key}
              stackId="jobs"
              // Not routed fills without a line, so its zero doesn't outline the whole stack in red.
              stroke={s.key === "notRouted" ? "none" : s.color}
              fill={s.color}
              fillOpacity={s.key === "notRouted" ? 0.6 : 0.35}
              strokeWidth={1.5}
              isAnimationActive={false}
            />
          ))}
        </AreaChart>
      </ChartContainer>
      <Legend series={series} />
    </Section>
  );
}

function Legend({ series }: { series: { key: string; label: string; color: string }[] }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5">
      {series.map((s) => (
        <span key={s.key} className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="size-2.5 rounded-sm" style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
    </div>
  );
}

function RoutersCard({ routers }: { routers: AdminRouter[] }) {
  return (
    <Section title={`Routers · ${routers.length}`}>
      <ul className="-my-5 divide-y">
        {routers.map((router) => (
          <li
            key={router.name}
            className="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-3 py-5 md:grid-cols-[14rem_minmax(0,1fr)]"
          >
            <div className="grid min-w-0 content-start gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium wrap-anywhere">{router.name}</h3>
                {router.isDefault && <Badge variant="secondary">Default</Badge>}
              </div>
              {!router.saved && <p className="text-xs text-muted-foreground">Never changed</p>}
              {router.repositories.map((repository) => (
                <p key={repository} className="text-xs wrap-anywhere text-muted-foreground">
                  {repository}
                </p>
              ))}
            </div>
            <ol className="grid content-start gap-2.5">
              {router.steps.map((step, i) => (
                // The same provider can come back later in a router.
                <li key={i} className="flex min-w-0 items-start gap-2.5 text-sm">
                  <span className="w-4 shrink-0 text-right font-mono text-xs leading-5 text-muted-foreground">
                    {i + 1}
                  </span>
                  <ProviderMark
                    provider={step.key}
                    className={cn("size-5 rounded-[5px]", step.skipped && "opacity-50")}
                  />
                  <span className="flex min-w-0 flex-wrap gap-x-2.5">
                    <span className={cn(step.skipped && "text-muted-foreground")}>
                      {machineStepLabel(step)}
                    </span>
                    <span className="text-muted-foreground first-letter:uppercase">
                      {stepNotes(step).join(" · ")}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function MembersCard({ workspace }: { workspace: AdminWorkspaceDetail }) {
  return (
    <Section title={`Members · ${workspace.members.length}`}>
      <ul className="grid gap-3">
        {workspace.members.map((m) => (
          <li key={m.userId} className="flex min-w-0 items-center gap-3">
            <UserAvatar user={m} />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{m.name}</p>
              <p className="truncate text-xs text-muted-foreground">{m.email}</p>
            </div>
            <Badge variant="outline" className="capitalize">
              {m.role}
            </Badge>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function MachinesCard({ workspace }: { workspace: AdminWorkspaceDetail }) {
  return (
    <Section title={`Machines · ${workspace.machines.length}`}>
      <div className="-mx-5 overflow-x-auto">
        <table className="w-full min-w-[36rem] text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr className="border-b">
              <th className="px-5 py-2 font-normal">Machine</th>
              <th className="px-3 py-2 font-normal">Owner</th>
              <th className="px-3 py-2 font-normal">Platform</th>
              <th className="px-3 py-2 text-right font-normal">CPUs</th>
              <th className="px-3 py-2 text-right font-normal">Jobs 7d</th>
              <th className="px-5 py-2 font-normal">Status</th>
            </tr>
          </thead>
          <tbody>
            {workspace.machines.map((m) => (
              <tr key={m.id} className="border-b last:border-0">
                <td className="px-5 py-2.5 font-medium">{m.name}</td>
                <td className="px-3 py-2.5 text-muted-foreground">{m.owner ?? "–"}</td>
                <td className="px-3 py-2.5 font-mono text-xs text-muted-foreground">
                  {[m.os, m.arch].filter(Boolean).join(" ")}
                </td>
                <td className="px-3 py-2.5 text-right tabular-nums">{m.cpus ?? "–"}</td>
                <td className="px-3 py-2.5 text-right tabular-nums">{exact(m.jobs7d)}</td>
                <td className="px-5 py-2.5">
                  <span className="flex items-center gap-2">
                    <span
                      className={cn(
                        "size-2 rounded-full",
                        m.online ? "bg-go" : "bg-muted-foreground/40",
                      )}
                    />
                    {m.online
                      ? "Online"
                      : m.lastSeenAt
                        ? `Seen ${timeAgo(m.lastSeenAt)}`
                        : m.online === null
                          ? "GitHub runner"
                          : "Never seen"}
                    {m.paused && <Badge variant="secondary">Paused</Badge>}
                    {m.sharing === "only_me" && (
                      <span className="text-xs text-muted-foreground">Only owner</span>
                    )}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function PlanCard({ plan }: { plan: PlanUsage | "loading" | "error" }) {
  return (
    <Section title="Plan and limits">
      {plan === "loading" ? (
        <p className="text-sm text-muted-foreground">Reading…</p>
      ) : plan === "error" ? (
        <p className="text-sm text-muted-foreground">Couldn't read the plan.</p>
      ) : (
        <div className="grid gap-4">
          <p className="text-sm">
            {planTitle(plan)}
            <span className="text-muted-foreground">
              {" "}
              · {monthName(plan.meter.month)} (UTC){planDetails(plan) && ` · ${planDetails(plan)}`}
            </span>
          </p>
          <PlanMeters usage={plan} />
        </div>
      )}
    </Section>
  );
}

const CREDIT_SOURCES: Record<string, string> = {
  stripe: "Top-up",
  auto_top_up: "Auto top-up",
  grant: "Grant",
  staging: "Staging",
};

const dollars = (micros: number) =>
  `${micros < 0 ? "-" : ""}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`;

function BalanceCard({
  balance,
  onGrant,
}: {
  balance: AdminBalance | "loading" | "error";
  onGrant: () => void;
}) {
  return (
    <Section
      title="Balance"
      action={
        <Button size="sm" variant="outline" onClick={onGrant}>
          Grant credit
        </Button>
      }
    >
      {balance === "loading" ? (
        <p className="text-sm text-muted-foreground">Reading…</p>
      ) : balance === "error" ? (
        <p className="text-sm text-muted-foreground">Couldn't read the balance.</p>
      ) : (
        <div className="grid gap-3">
          <p className="text-sm">
            <span className="text-lg font-semibold tabular-nums">
              {dollars(balance.balanceMicros)}
            </span>
            <span className="text-muted-foreground">
              {" "}
              · {dollars(balance.heldMicros)} held · {dollars(balance.spendableMicros)} spendable
            </span>
          </p>
          {balance.credits.length === 0 ? (
            <p className="text-sm text-muted-foreground">No credits yet.</p>
          ) : (
            <ul className="grid divide-y text-sm">
              {balance.credits.map((credit) => (
                <li key={credit.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0 truncate">
                    {CREDIT_SOURCES[credit.source] ?? credit.source}
                    <span className="text-muted-foreground">
                      {credit.by && ` · ${credit.by}`} · {timeAgo(credit.createdAt)}
                    </span>
                  </span>
                  <span className="tabular-nums">+{dollars(credit.amountMicros)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Section>
  );
}

function RateLimitCard({ limits }: { limits: WorkspaceRateLimit | "loading" | "error" }) {
  return (
    <Section title="GitHub API">
      {limits === "loading" ? (
        <p className="text-sm text-muted-foreground">Reading…</p>
      ) : limits === "error" ? (
        <p className="text-sm text-muted-foreground">Couldn't read GitHub's rate limit.</p>
      ) : (
        <div className="grid gap-4">
          {limits.core && <Meter label="REST (core)" bucket={limits.core} />}
          {limits.actionsRunnerRegistration && (
            <Meter label="Runner registrations" bucket={limits.actionsRunnerRegistration} />
          )}
          {limits.graphql && <Meter label="GraphQL" bucket={limits.graphql} />}
        </div>
      )}
    </Section>
  );
}

function Meter({ label, bucket }: { label: string; bucket: RateBucket }) {
  const used = bucket.limit ? bucket.used / bucket.limit : 0;
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span>{label}</span>
        <span className="font-mono text-xs tabular-nums">
          {exact(bucket.remaining)} left of {exact(bucket.limit)}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-raised-2">
        <div
          className={cn(
            "h-full rounded-full",
            used >= 0.9 ? "bg-destructive" : used >= 0.8 ? "bg-run" : "bg-go",
          )}
          style={{ width: `${Math.max(used * 100, bucket.used ? 1 : 0)}%` }}
        />
      </div>
      <p className="text-xs text-muted-foreground">{resetsIn(bucket.reset)}</p>
    </div>
  );
}

function bucketTitle(start: number, jobs: JobsOverTime) {
  if (jobs.bucketMs >= 86_400_000) return shortDate(start);
  const time = zoneFormat({ weekday: "short", hour: "numeric" });
  return `${time.format(start)} – ${zoneFormat({ hour: "numeric" }).format(start + jobs.bucketMs)}`;
}

const rangeText = (range: WorkspaceRange) =>
  ({ "24h": "last 24 hours", "7d": "last 7 days", "30d": "last 30 days" })[range];

const share = (part: number, whole: number) =>
  whole ? `${((part / whole) * 100).toFixed(1).replace(/\.0$/, "")}% of jobs` : "0% of jobs";

function resetsIn(reset: string, now = Date.now()) {
  const minutes = Math.ceil((new Date(reset).getTime() - now) / 60_000);
  return minutes <= 0 ? "Resets now" : `Resets in ${minutes} min`;
}
