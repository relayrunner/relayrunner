import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { DataTable, dataTableColumns } from "@/components/ui/data-table";
import {
  approvePrice,
  dismissPrice,
  listPrices,
  type PendingPrice,
  type PriceCheckStatus,
  runPriceCheck,
  type AdminRate,
} from "@/lib/admin";
import { errorText } from "@/lib/api";
import { timeAgo } from "@/lib/activity";
import { providerInfo } from "@/lib/provider-catalog";
import { rateText } from "@/lib/providers";

// Operator admin, behind Cloudflare Access and an operator session
// (apps/api/src/routes/admin-prices.ts).
export const Route = createFileRoute("/_authed/_workspace/admin/prices")({
  loader: () => listPrices(),
  component: PricesPage,
});

const providerName = (id: string) => providerInfo(id).name;

const rateKey = (rate: Pick<AdminRate, "provider" | "rate">) => `${rate.provider}:${rate.rate}`;
const perText = (rate: Pick<AdminRate, "per">) => (rate.per === "vcpu" ? " per vCPU" : "");

function PricesPage() {
  const loaded = Route.useLoaderData();
  const [data, setData] = useState(loaded);
  const { rates, pending, checks } = data;
  const [notice, setNotice] = useState<string | null>(null);

  async function reload(message: string) {
    setData(await listPrices());
    setNotice(message);
  }

  return (
    <section className="grid gap-6">
      <PageHeader title="Prices">
        List prices for each provider's runners, by the day they took effect. Jobs are priced at the
        rate on the day they ran. To change a price, change our copy of the provider's prices
        (providers/catalog/&lt;id&gt;/prices.json) in a pull request.
      </PageHeader>

      <PriceCheck pending={pending} checks={checks} onChange={reload} />

      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}

      <DataTable columns={columns} data={rates} getRowId={rateKey} />
    </section>
  );
}

const TOP = { className: "py-3 align-top" };

const column = dataTableColumns<AdminRate>();
const columns = column.columns([
  column.accessor((rate) => providerName(rate.provider), {
    id: "provider",
    header: "Provider",
    sortFn: "text",
    meta: { className: "py-3 align-top font-medium" },
  }),
  column.accessor("rate", {
    header: "Rate",
    sortFn: "text",
    meta: { className: "py-3 align-top font-mono text-xs" },
  }),
  column.accessor((rate) => rate.current ?? undefined, {
    id: "today",
    header: "Today",
    sortFn: "basic",
    meta: { className: "py-3 align-top whitespace-nowrap" },
    cell: ({ row }) => `${rateText(row.original.current)}${perText(row.original)}`,
  }),
  column.display({
    id: "history",
    header: "History",
    meta: TOP,
    cell: ({ row }) => <History rate={row.original} />,
  }),
]);

function History({ rate }: { rate: AdminRate }) {
  return (
    <ul className="grid gap-1">
      {rate.rows.map((row) => (
        <li key={row.from}>
          {row.from}: {rateText(row.usd)}
        </li>
      ))}
    </ul>
  );
}

// What the daily price check found: price file reads held for approval, prices a page or file
// shows that differ from ours, and when it last read each provider's page.
function PriceCheck({
  pending,
  checks,
  onChange,
}: {
  pending: PendingPrice[];
  checks: PriceCheckStatus[];
  onChange: (message: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failed = checks.filter((check) => check.error);
  const last = checks
    .map((check) => check.checkedAt)
    .sort()
    .at(-1);

  async function act(run: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError(null);
    try {
      await run();
      await onChange(message);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setBusy(false);
    }
  }

  const name = (price: PendingPrice) => `${providerName(price.provider)} ${price.rate}`;

  return (
    <section className="grid max-w-5xl gap-3 rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">Price check</h2>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => act(runPriceCheck, "Checked every provider's price page.")}
        >
          Check now
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Each provider's price page or file is read once a day. A price that differs from ours only
        shows here: jobs keep our price until our copy changes. A price file read that moves a price
        more than 2x waits here until you approve it.{last && ` Last checked ${timeAgo(last)}.`}
      </p>
      {failed.map((check) => (
        <p key={check.provider} className="text-sm text-destructive">
          Couldn't read {providerName(check.provider)}'s price page: {check.error}
        </p>
      ))}
      {error && <p className="text-sm text-destructive">{error}</p>}
      {pending.length > 0 && (
        <ul className="grid gap-2">
          {pending.map((price) => (
            <li key={price.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="font-medium">{name(price)}</span>
              <span className="tabular-nums">
                {rateText(price.usd)}
                {perText(price)} from {price.from}
              </span>
              <span className="text-muted-foreground tabular-nums">
                now {rateText(price.current)}
              </span>
              {price.source && (
                <a
                  href={price.source}
                  className="text-muted-foreground underline-offset-2 hover:underline"
                >
                  source
                </a>
              )}
              {!price.held && <span className="text-muted-foreground">differs from ours</span>}
              <span className="flex gap-1">
                {price.held && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      act(() => approvePrice(price.id), `Approved the ${name(price)} price.`)
                    }
                  >
                    Approve
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    act(() => dismissPrice(price.id), `Dismissed the ${name(price)} price.`)
                  }
                >
                  Dismiss
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
