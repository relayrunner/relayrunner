// The hosted runners table, the same one the site's /integrations page shows: each runner cloud's
// list price for one runner of the picked platform and size, with its cheapest plan. Here it's two
// tables: the runner clouds this workspace connected, each with its setup status, and the rest, each
// with a Connect button. Behind `provider-api` both show each provider's usage methods instead of
// its plan.
import { isApiProvider, isSandboxProvider, providerPlans } from "@relayrunner/providers";
import {
  hiddenRows,
  hourText,
  minuteText,
  RUNNER_TABLE_ROWS,
  rowsFor,
  TABLE_PLATFORMS,
  TABLE_SIZES,
  type TablePlatform,
  type TableSize,
  UNPRICED_TABLE_ROWS,
} from "@relayrunner/providers/runner-table";
import { Link } from "@tanstack/react-router";
import type { UsageMethod } from "@relayrunner/providers/catalog";
import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ProviderMark } from "@/components/providers";
import { TrustSeal } from "@/components/provider-trust";
import { OptionPicker } from "@/components/range-picker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  PHONE_HIDDEN,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { catalogProviders, isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { METHOD_LABELS, METHOD_ORDER } from "@/lib/usage-methods";
import { cn } from "@/lib/utils";

const PLATFORM_OPTIONS = TABLE_PLATFORMS.map((p) => ({ value: p.id, label: p.label }));
const SIZE_OPTIONS = TABLE_SIZES.map((n) => ({ value: n, label: `${n} vCPU` }));
const SORT_OPTIONS = [
  { value: "name", label: "Name" },
  { value: "price", label: "Price" },
] as const;

const isLive = (id: string) => providerInfo(id).status === "live";

/** How a workspace can use a provider: the methods switched on for it, and the ones it has set up. */
export type ProviderMethodsState = { on: UsageMethod[]; set: UsageMethod[] };

export function HostedRunnersTable({
  connected,
  status,
  extra = [],
  methods,
  operator = false,
}: {
  connected: ReadonlySet<string>;
  /** More unpriced rows, such as Modal while it's behind its flag. */
  extra?: readonly { id: string; why: string }[];
  /** What a connected runner cloud's last cell says, such as how far its setup got. */
  status?: (id: string) => ReactNode;
  /**
   * Each provider's usage methods, behind `provider-api`: provider, per-minute price and methods,
   * with the plan and what it includes in the Subscription hover. A provider with any method set up
   * counts as connected.
   */
  methods?: (id: string) => ProviderMethodsState;
  /** A RelayRunner operator is looking: lists Hidden providers too, marked. */
  operator?: boolean;
}) {
  const [platform, setPlatform] = useState<TablePlatform>("linux");
  const [size, setSize] = useState<TableSize>(2);
  const [sort, setSort] = useState<"name" | "price">("name");
  const mac = platform === "macos";
  // An operator can take a provider off everyone else's list in the admin.
  const listed = (id: string) => isKnownProvider(id) && (operator || isLive(id));
  const rows = rowsFor(
    RUNNER_TABLE_ROWS.filter((row) => listed(row.id)),
    platform,
    size,
    sort,
  );
  const unpriced = [
    ...UNPRICED_TABLE_ROWS,
    ...extra,
    ...(operator ? hiddenRows(catalogProviders()) : []),
  ].filter((row) => listed(row.id));
  // GitHub's own runners need nothing.
  const isConnected = (id: string) =>
    id === "github" || (methods ? methods(id).set.length > 0 : connected.has(id));

  const statusCell = (id: string, plan?: { plan: string; trial?: string; free: string }) =>
    methods ? (
      <>
        <TableCell className={cn(!isConnected(id) && PHONE_HIDDEN)}>
          <MethodChips state={methods(id)} plan={plan} />
        </TableCell>
        <TableCell className={cn("text-right", isConnected(id) && PHONE_HIDDEN)}>
          {!isConnected(id) && <ConnectButton id={id} />}
        </TableCell>
      </>
    ) : (
      <TableCell className={cn("text-right", isConnected(id) && PHONE_HIDDEN)}>
        {isConnected(id) ? (status?.(id) ?? <ConnectedMark />) : <ConnectButton id={id} />}
      </TableCell>
    );
  const priced = (part: typeof rows) =>
    part.map(({ row, cell }) => (
      <TableRow key={row.id}>
        <TableCell className="py-3">
          <ProviderName
            id={row.id}
            label={mac ? `${cell.label} · ${cell.vcpus} vCPU` : cell.label}
          />
        </TableCell>
        <TableCell className="text-right font-mono text-[13px] whitespace-nowrap">
          {minuteText(cell.usd)}
        </TableCell>
        {!methods && (
          <TableCell
            className={cn(
              "text-right font-mono text-[13px] whitespace-nowrap text-ink-2",
              PHONE_HIDDEN,
            )}
          >
            {hourText(cell.usd)}
          </TableCell>
        )}
        {/* With usage methods, the plan and what it includes sit in Subscription's hover. */}
        {!methods && (
          <TableCell className={cn("pl-10", PHONE_HIDDEN)}>
            <span className="grid leading-tight">
              <span className="truncate">{row.plan}</span>
              {row.trial && (
                <span className="truncate text-xs text-muted-foreground">{row.trial}</span>
              )}
            </span>
          </TableCell>
        )}
        {!methods && (
          <TableCell
            className={cn(
              "truncate",
              row.free === "None" ? "text-muted-foreground" : "text-ink-2",
              PHONE_HIDDEN,
            )}
          >
            {row.free}
          </TableCell>
        )}
        {statusCell(row.id, { plan: row.plan, trial: row.trial ?? undefined, free: row.free })}
      </TableRow>
    ));
  const others = (part: typeof unpriced) =>
    part.map((row) => (
      <TableRow key={row.id}>
        <TableCell className="py-3">
          <ProviderName id={row.id} label={row.why} plain labelOnPhones={!methods} />
        </TableCell>
        <TableCell className={cn("text-right text-muted-foreground", !methods && "sm:hidden")}>
          —
        </TableCell>
        {!methods && (
          <TableCell colSpan={4} className={cn("text-right text-muted-foreground", PHONE_HIDDEN)}>
            {row.why}
          </TableCell>
        )}
        {statusCell(row.id)}
      </TableRow>
    ));
  const groups = [
    { title: "Connected", connected: true },
    { title: "Not connected", connected: false },
  ].map((group) => ({
    ...group,
    rows: rows.filter(({ row }) => isConnected(row.id) === group.connected),
    unpriced: unpriced.filter((row) => isConnected(row.id) === group.connected),
  }));

  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2 sm:hidden">
        <OptionMenu
          label="Platform"
          options={PLATFORM_OPTIONS}
          value={platform}
          onChange={setPlatform}
        />
        {/* macOS runners come in one size each, which the label says. */}
        {!mac && <OptionMenu label="Size" options={SIZE_OPTIONS} value={size} onChange={setSize} />}
        <OptionMenu
          label="Sort"
          options={SORT_OPTIONS}
          value={sort}
          onChange={setSort}
          prefix="By "
          className="ml-auto"
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 max-sm:hidden">
        <OptionPicker
          label="Platform"
          options={PLATFORM_OPTIONS}
          value={platform}
          onChange={setPlatform}
        />
        <OptionPicker
          label="Size"
          options={SIZE_OPTIONS}
          // macOS runners come in one size each, which the label says.
          value={mac ? null : size}
          onChange={setSize}
          disabled={mac}
        />
        <div className="flex items-center gap-2 text-sm text-muted-foreground sm:ml-auto">
          <span>Sort</span>
          <OptionPicker label="Sort" options={SORT_OPTIONS} value={sort} onChange={setSort} />
        </div>
      </div>
      {rows.length === 0 && (
        <p className="rounded-xl border border-dashed bg-card px-4 py-6 text-center text-sm text-muted-foreground">
          None of the runner clouds sell this runner.
        </p>
      )}
      <TooltipProvider>
        <div className="mt-2 grid gap-8">
          {groups.map(
            (group) =>
              group.rows.length + group.unpriced.length > 0 && (
                <section key={group.title} aria-label={group.title} className="grid gap-3">
                  <h3 className="text-sm font-medium">{group.title}</h3>
                  <ProvidersTable methods={!!methods} connected={group.connected}>
                    {priced(group.rows)}
                    {others(group.unpriced)}
                  </ProvidersTable>
                </section>
              ),
          )}
        </div>
      </TooltipProvider>
    </div>
  );
}

/** OptionPicker's choice as a menu, for phones, where a row of buttons per choice takes up the screen. */
function OptionMenu<V extends string | number>({
  label,
  options,
  value,
  onChange,
  prefix,
  className,
}: {
  label: string;
  options: readonly { value: V; label: string }[];
  value: V;
  onChange: (value: V) => void;
  /** Words before the chosen option, when it doesn't say what it's for by itself. */
  prefix?: string;
  className?: string;
}) {
  const chosen = options.find((option) => option.value === value);
  return (
    <Select
      value={String(value)}
      onValueChange={(next) => {
        const option = options.find((o) => String(o.value) === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger size="sm" aria-label={label} className={className}>
        <SelectValue>
          {prefix}
          {prefix ? chosen?.label.toLowerCase() : chosen?.label}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={String(option.value)}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function ProviderName({
  id,
  label,
  plain,
  labelOnPhones,
}: {
  id: string;
  label: string;
  /** The label is words rather than a runner label. */
  plain?: boolean;
  /** Show the label on phones only, where the row has no room for it elsewhere. */
  labelOnPhones?: boolean;
}) {
  const info = providerInfo(id);
  return (
    <Link
      to="/providers/$provider"
      params={{ provider: id }}
      className="group flex min-w-0 items-center gap-2.5 sm:gap-3"
    >
      <ProviderMark provider={id} className="size-7 shrink-0 rounded-md" />
      <span className="grid min-w-0 leading-tight">
        <span className="flex flex-wrap items-center gap-x-1.5">
          <span className="flex items-center gap-1.5">
            <span className="font-medium group-hover:underline">{info.name}</span>
            <TrustSeal provider={info} />
          </span>
          {!isLive(id) && <Badge variant="idle">Hidden</Badge>}
        </span>
        {plain ? (
          <span
            className={cn("truncate text-xs text-muted-foreground", labelOnPhones && "sm:hidden")}
          >
            {label}
          </span>
        ) : (
          <code className="truncate font-mono text-xs text-muted-foreground">{label}</code>
        )}
      </span>
    </Link>
  );
}

/**
 * Fixed column widths, so the two tables line up and switching platform or size doesn't move the
 * columns. Phones show the provider, its per-minute price and a Connect button, or its usage methods once
 * connected; the provider's page has the rest.
 */
function ProvidersTable({
  methods,
  connected,
  children,
}: {
  methods: boolean;
  connected: boolean;
  children: ReactNode;
}) {
  return (
    <Table className={cn("tabular-nums sm:table-fixed", !methods && "sm:min-w-2xl")}>
      <colgroup>
        {(methods
          ? ["sm:w-[40%]", "sm:w-[14%]", "sm:w-[28%]", "sm:w-[18%]"]
          : [
              "sm:w-[25%]",
              "sm:w-[13%] xl:w-[9%]",
              "sm:w-[12%] xl:w-[9%]",
              "sm:w-[17%] xl:w-[24%]",
              "sm:w-[13%] xl:w-[18%]",
              "sm:w-[20%] xl:w-[15%]",
            ]
        ).map((width, i) => (
          <col key={i} className={width} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow>
          <TableHead>Provider</TableHead>
          <TableHead className="text-right whitespace-nowrap">Per minute</TableHead>
          {methods ? (
            <TableHead className={cn("sm:pl-10", !connected && PHONE_HIDDEN)}>Methods</TableHead>
          ) : (
            <>
              <TableHead className={cn("text-right", PHONE_HIDDEN)}>Per hour</TableHead>
              <TableHead className={cn("pl-10", PHONE_HIDDEN)}>Plan</TableHead>
              <TableHead className={PHONE_HIDDEN}>Free</TableHead>
            </>
          )}
          <TableHead className={cn(connected && PHONE_HIDDEN)}>
            <span className="sr-only">Connect</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

function ConnectedMark() {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
      <CheckIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
      Connected
    </span>
  );
}

function ConnectButton({ id }: { id: string }) {
  const url = providerPlans(id)?.connectUrl;
  // A sandbox provider connects on its own page, with a token from the workspace's account.
  if (!url && isSandboxProvider(id) && !isApiProvider(id))
    return (
      <Button asChild size="sm" variant="outline">
        <Link to="/providers/$provider" params={{ provider: id }} search={{ view: "connection" }}>
          Connect
          <span className="sr-only"> {providerInfo(id).name}</span>
        </Link>
      </Button>
    );
  if (!url) return null;
  return (
    <Button asChild size="sm" variant="outline">
      <a href={url} target="_blank" rel="noreferrer">
        Connect
        <ArrowUpRightIcon aria-hidden className="max-sm:hidden" />
        <span className="sr-only"> {providerInfo(id).name} (opens its site)</span>
      </a>
    </Button>
  );
}

/**
 * The methods switched on for a provider, in full when set up and faded when not. Subscription's
 * hover has the provider's cheapest plan and what it includes.
 */
function MethodChips({
  state,
  plan,
}: {
  state: ProviderMethodsState;
  plan?: { plan: string; trial?: string; free: string };
}) {
  return (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] sm:pl-6">
      {METHOD_ORDER.filter((m) => state.on.includes(m)).map((m) => {
        const { label, icon: Icon } = METHOD_LABELS[m];
        const set = state.set.includes(m);
        const word = (
          <span
            className={cn(
              "inline-flex items-center gap-1.5",
              set ? "text-foreground" : "text-muted-foreground/45",
            )}
          >
            <Icon aria-hidden className="size-3.5 max-sm:hidden" />
            {label}
            <span className="sr-only">{set ? " (set up)" : " (not set up)"}</span>
          </span>
        );
        if (m !== "subscription" || !plan) return <span key={m}>{word}</span>;
        return (
          <Tooltip key={m}>
            <TooltipTrigger asChild>
              <button type="button" className="cursor-default outline-none">
                {word}
              </button>
            </TooltipTrigger>
            <TooltipContent className="grid gap-0.5 text-left">
              <span>{plan.plan}</span>
              {plan.trial && <span className="opacity-70">{plan.trial}</span>}
              <span className="opacity-70">Included: {plan.free}</span>
            </TooltipContent>
          </Tooltip>
        );
      })}
    </span>
  );
}
