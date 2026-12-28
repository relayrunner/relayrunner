import { Link, useNavigate } from "@tanstack/react-router";
import { ProviderMark } from "@/components/providers";
import { OptionPicker } from "@/components/range-picker";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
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
    <div className="grid gap-4">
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
          <Card key={method} className="py-4">
            <CardHeader className="grid gap-1.5 px-4">
              <CardDescription>{METHODS[method].total}</CardDescription>
              <CardTitle className="text-2xl font-semibold tabular-nums">
                {formatMicros(spend.totals[method])}
              </CardTitle>
            </CardHeader>
          </Card>
        ))}
      </div>
      <Card className="py-4">
        <CardHeader className="px-4">
          <CardTitle>By provider</CardTitle>
        </CardHeader>
        <CardContent className="px-4">
          {spend.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No provider jobs in {monthName(spend.month)}.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Paid with</TableHead>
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
                    </TableCell>
                    <TableCell className="text-muted-foreground">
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
        </CardContent>
      </Card>
    </div>
  );
}
