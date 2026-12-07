// The hosted runners table, the same one the site's /integrations page shows: each runner cloud's
// list price for one runner of the picked platform and size, with its cheapest plan, and here a
// Connect button for the ones this workspace hasn't connected yet.
import { providerPlans } from "@relayrunner/providers";
import {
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
import { ArrowUpRightIcon, CheckIcon } from "lucide-react";
import { useState } from "react";
import { ProviderMark } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { Button } from "@/components/ui/button";
import {
  PHONE_HIDDEN,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { isKnownProvider, providerInfo } from "@/lib/provider-catalog";
import { cn } from "@/lib/utils";
import {
  CommunityConnectDialog,
  CommunityTag,
  isVerified,
  proto,
  protoOpen,
  protoShow,
  Seal,
  SealHover,
} from "@/lib/proto-trust";

const PLATFORM_OPTIONS = TABLE_PLATFORMS.map((p) => ({ value: p.id, label: p.label }));
const SIZE_OPTIONS = TABLE_SIZES.map((n) => ({ value: n, label: `${n} vCPU` }));
const SORT_OPTIONS = [
  { value: "name", label: "Name" },
  { value: "price", label: "Price" },
] as const;

// An operator can take a provider off the list in the admin.
const listed = (id: string) => isKnownProvider(id) && providerInfo(id).status === "live";

export function HostedRunnersTable({
  connected: realConnected,
}: {
  connected: ReadonlySet<string>;
}) {
  const p = proto();
  const connected: ReadonlySet<string> = p
    ? new Set(["blacksmith", "ubicloud", "depot"])
    : realConnected;
  const [trust, setTrust] = useState<"verified" | "all">(
    protoShow() === "all" ? "all" : "verified",
  );
  const [platform, setPlatform] = useState<TablePlatform>("linux");
  const [size, setSize] = useState<TableSize>(2);
  const [sort, setSort] = useState<"name" | "price">("name");
  const mac = platform === "macos";
  const shown = (id: string) =>
    listed(id) && !(p === "d" && trust === "verified" && !isVerified(id));
  let rows = rowsFor(
    RUNNER_TABLE_ROWS.filter((row) => shown(row.id)),
    platform,
    size,
    sort,
  );
  let unpriced = UNPRICED_TABLE_ROWS.filter((row) => shown(row.id));
  if (p === "b") {
    const v = (id: string) => (isVerified(id) ? 0 : 1);
    rows = rows.toSorted((a, b) => v(a.row.id) - v(b.row.id));
    unpriced = unpriced.toSorted((a, b) => v(a.id) - v(b.id));
  }
  const allRows = [
    ...rows.map((r) => ({ id: r.row.id, r, u: undefined })),
    ...unpriced.map((u) => ({ id: u.id, r: undefined, u })),
  ];
  if (p === "b") allRows.sort((a, b) => Number(!isVerified(a.id)) - Number(!isVerified(b.id)));
  const communityCount = UNPRICED_TABLE_ROWS.concat([])
    .map((r) => r.id)
    .concat(RUNNER_TABLE_ROWS.map((r) => r.id))
    .filter((id) => listed(id) && !isVerified(id)).length;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        {p === "d" && (
          <>
            <OptionPicker
              label="Providers"
              options={[
                { value: "verified", label: "Verified" },
                { value: "all", label: `All` },
              ]}
              value={trust}
              onChange={setTrust}
            />
            <span className="h-5 w-px bg-border" />
          </>
        )}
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
      {/* Fixed column widths, so switching platform or size doesn't move the columns. Phones show
          the provider and its per-minute price; its page has the plan and a way to connect. */}
      <Table className="tabular-nums sm:min-w-[960px] sm:table-fixed">
        <colgroup>
          <col className="sm:w-[31%]" />
          <col className="sm:w-[9%]" />
          <col className="sm:w-[9%]" />
          <col className="sm:w-[19%]" />
          <col className="sm:w-[18%]" />
          <col className="sm:w-[14%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Provider</TableHead>
            <TableHead className="text-right">Per minute</TableHead>
            <TableHead className={cn("text-right", PHONE_HIDDEN)}>Per hour</TableHead>
            <TableHead className={cn("pl-10", PHONE_HIDDEN)}>Plan</TableHead>
            <TableHead className={PHONE_HIDDEN}>Included</TableHead>
            <TableHead className={PHONE_HIDDEN}>
              <span className="sr-only">Connect</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && (
            <TableRow>
              <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                None of the runner clouds sell this runner.
              </TableCell>
            </TableRow>
          )}
          {allRows.map(({ id, r, u }, i) => {
            const groupHead =
              p === "b" && (i === 0 || isVerified(allRows[i - 1]!.id) !== isVerified(id));
            return [
              groupHead && (
                <TableRow key={`${id}-head`} className="hover:bg-transparent">
                  <TableCell
                    colSpan={6}
                    className="bg-muted/40 py-2 text-xs font-medium text-muted-foreground"
                  >
                    {isVerified(id) ? (
                      <span className="flex items-center gap-1.5">
                        <Seal className="size-3.5" /> Verified
                      </span>
                    ) : (
                      "Community"
                    )}
                  </TableCell>
                </TableRow>
              ),
              r ? (
                <TableRow key={id}>
                  <TableCell className="py-3">
                    <ProviderName
                      id={id}
                      label={mac ? `${r.cell.label} · ${r.cell.vcpus} vCPU` : r.cell.label}
                    />
                  </TableCell>
                  <TableCell className="text-right font-mono text-[13px] whitespace-nowrap">
                    {minuteText(r.cell.usd)}
                  </TableCell>
                  <TableCell
                    className={cn(
                      "text-right font-mono text-[13px] whitespace-nowrap text-ink-2",
                      PHONE_HIDDEN,
                    )}
                  >
                    {hourText(r.cell.usd)}
                  </TableCell>
                  <TableCell className={cn("truncate pl-10", PHONE_HIDDEN)}>{r.row.plan}</TableCell>
                  <TableCell className={cn("truncate text-ink-2", PHONE_HIDDEN)}>
                    {r.row.included}
                  </TableCell>
                  <TableCell className={cn("text-right", PHONE_HIDDEN)}>
                    <ConnectCell id={id} connected={connected.has(id)} />
                  </TableCell>
                </TableRow>
              ) : (
                <TableRow key={id}>
                  <TableCell className="py-3">
                    <ProviderName id={id} />
                  </TableCell>
                  <TableCell colSpan={4} className="text-right text-muted-foreground">
                    {u!.why}
                  </TableCell>
                  <TableCell className={cn("text-right", PHONE_HIDDEN)}>
                    <ConnectCell id={id} connected={connected.has(id)} />
                  </TableCell>
                </TableRow>
              ),
            ];
          })}
          {p === "d" && trust === "verified" && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={6} className="py-3">
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => setTrust("all")}
                >
                  Show {communityCount} community runner clouds
                </Button>
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function ProviderName({ id, label }: { id: string; label?: string }) {
  const { name } = providerInfo(id);
  return (
    <Link
      to="/providers/$provider"
      params={{ provider: id }}
      className="group flex min-w-0 items-center gap-3"
    >
      <ProviderMark provider={id} className="size-7 shrink-0 rounded-md" />
      <span className="grid min-w-0 leading-tight">
        <span className="flex items-center gap-1.5">
          <span className="font-medium group-hover:underline">{name}</span>
          {proto() === "a" && isVerified(id) && <Seal />}
          {proto() === "e" && isVerified(id) && <SealHover id={id} />}
          {(proto() === "c" || proto() === "d") && !isVerified(id) && <CommunityTag />}
        </span>
        {label && <code className="truncate font-mono text-xs text-muted-foreground">{label}</code>}
      </span>
    </Link>
  );
}

// Connected once the org has installed the cloud's GitHub App or a job ran on it. GitHub's own
// runners need nothing.
function ConnectCell({ id, connected }: { id: string; connected: boolean }) {
  if (connected || id === "github") {
    return (
      <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
        <CheckIcon aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
        Connected
      </span>
    );
  }
  const url = providerPlans(id)?.connectUrl;
  if (!url) return null;
  if (proto() === "c" && !isVerified(id)) return <CommunityConnect id={id} url={url} />;
  return (
    <Button asChild size="sm" variant="outline">
      <a href={url} target="_blank" rel="noreferrer">
        Connect
        <ArrowUpRightIcon aria-hidden />
        <span className="sr-only"> {providerInfo(id).name} (opens its site)</span>
      </a>
    </Button>
  );
}

function CommunityConnect({ id, url }: { id: string; url: string }) {
  const [open, setOpen] = useState(protoOpen() && id === "latchkey");
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Connect
      </Button>
      <CommunityConnectDialog id={id} url={url} open={open} onOpenChange={setOpen} />
    </>
  );
}
