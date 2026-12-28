import { Link, useNavigate } from "@tanstack/react-router";
import { ProviderMark } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { StatTile } from "@/components/stat-tile";
import {
  Table,
  TableBody,
  TableCaption,
  PHONE_HIDDEN,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { UsageMethod } from "@relayrunner/providers/catalog";
import { formatMicros, type SpendMonth } from "@/lib/balance";
import { providerInfo } from "@/lib/provider-catalog";

const METHODS: Record<UsageMethod, { total: string; paidWith: string }> = {
  balance: { total: "From balance", paidWith: "Balance" },
  byok: { total: "On your keys", paidWith: "Your key" },
  subscription: { total: "On your subscriptions", paidWith: "Subscription" },
};

const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

/** Billing's Spend tab: a month's provider spend by how it was paid for, and by provider. */
export function SpendTab({ spend }: { spend: SpendMonth }) {
  const navigate = useNavigate({ from: "/billing" });
  const months = spend.months.map((value, i) => ({
    value,
    label: i === 0 ? "This month" : monthName(value),
  }));
  return (
    <div className="grid grid-cols-1 gap-4">
      <OptionPicker
        label="Month"
        options={months}
        value={spend.month}
        onChange={(month) =>
          navigate({
            search: (search) => ({
              ...search,
              month: month === spend.months[0] ? undefined : month,
            }),
          })
        }
      />
      <div className="grid gap-4 sm:grid-cols-3">
        {(["balance", "byok", "subscription"] as const).map((method) => (
          <StatTile
            key={method}
            label={METHODS[method].total}
            value={formatMicros(spend.totals[method])}
          />
        ))}
      </div>
      {spend.rows.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
          No provider jobs in {monthName(spend.month)}.
        </p>
      ) : (
        <Table>
          <TableCaption>By provider</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>Provider</TableHead>
              <TableHead className={PHONE_HIDDEN}>Paid with</TableHead>
              <TableHead className="text-right">Jobs</TableHead>
              <TableHead className="text-right">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {spend.rows.map((row) => (
              <TableRow key={`${row.provider}.${row.method}`}>
                <TableCell>
                  <Link
                    to="/providers/$provider"
                    params={{ provider: row.provider }}
                    className="flex w-fit items-center gap-2 font-medium hover:underline"
                  >
                    <ProviderMark provider={row.provider} />
                    {providerInfo(row.provider).name}
                  </Link>
                  <span className="ml-7 text-xs text-muted-foreground sm:hidden">
                    {METHODS[row.method].paidWith}
                  </span>
                </TableCell>
                <TableCell className={`text-muted-foreground ${PHONE_HIDDEN}`}>
                  {METHODS[row.method].paidWith}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {row.jobs.toLocaleString("en-US")}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatMicros(row.costMicros)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
