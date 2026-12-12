import { createFileRoute, useRouter } from "@tanstack/react-router";
import { AppError } from "@relayrunner/errors";
import { useEffect, useState, type FormEvent } from "react";
import { PageHeader } from "@/components/page-header";
import { ProviderMark, providerStyle } from "@/components/providers";
import { RunLink } from "@/components/run-sheet";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { errorText } from "@/lib/api";
import {
  type Balance,
  type BalanceCharge,
  type BalanceCharges,
  confirmTopUp,
  formatBilledSeconds,
  formatMicros,
  readBalance,
  readCharges,
  startTopUp,
} from "@/lib/balance";
import { requireFlagRoute } from "@/lib/flags";
import { useLiveRefresh } from "@/lib/live-refresh";
import { canManage } from "@/lib/roles";
import { formatDateTime } from "@/lib/time-zone";

export const Route = createFileRoute("/_authed/_workspace/settings/balance")({
  // Back from Stripe Checkout with ?session_id=cs_… (routes/balance.ts in the API).
  validateSearch: (search: Record<string, unknown>): { session_id?: string } =>
    typeof search.session_id === "string" ? { session_id: search.session_id } : {},
  beforeLoad: requireFlagRoute("provider-api"),
  // Only owners and admins may read it; members see a note instead.
  loader: async ({ context }) => {
    if (!canManage(context.current.role)) return null;
    const [balance, charges] = await Promise.all([readBalance(), readCharges()]);
    return { balance, charges };
  },
  component: BalancePage,
});

function BalancePage() {
  const data = Route.useLoaderData();

  return (
    <section>
      <PageHeader className="max-w-3xl" title="Balance">
        Money you add here pays for jobs that run on partner runners. You pay by card through
        Stripe, from $1 to $500 at a time.
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        {data ? (
          <>
            <BalanceCard balance={data.balance} />
            <TopUpsCard balance={data.balance} />
            <ChargesCard
              // A fresh first page, such as after a top-up, starts the list over.
              key={data.charges.charges[0]?.id ?? "none"}
              first={data.charges}
            />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            Only owners and admins can see and add to the balance.
          </p>
        )}
      </div>
    </section>
  );
}

function BalanceCard({ balance }: { balance: Balance }) {
  const waiting = useReturnFromCheckout();
  return (
    <Card className="py-4">
      <CardHeader className="flex flex-wrap items-start justify-between gap-4 px-4">
        <div className="grid gap-1.5">
          <CardDescription>Current balance</CardDescription>
          <CardTitle className="text-2xl font-semibold tabular-nums">
            {formatMicros(balance.balanceMicros)}
          </CardTitle>
          {balance.balanceMicros < 0 && (
            <p className="max-w-md text-sm text-muted-foreground">
              Your balance is below zero because a job's charge came to more than was left on it.
              Adding funds covers the difference.
            </p>
          )}
          {waiting && (
            <p className="text-sm text-muted-foreground">
              Payment received. Your balance updates as soon as Stripe confirms it.
            </p>
          )}
        </div>
        <AddFunds min={balance.minTopUpUsd} max={balance.maxTopUpUsd} />
      </CardHeader>
    </Card>
  );
}

/**
 * Back from Checkout: asks the API to check the payment, since the webhook may not have arrived,
 * and again every few seconds until Stripe confirms it. Answers whether it's still waiting.
 */
function useReturnFromCheckout() {
  const { session_id: sessionId } = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const [waiting, setWaiting] = useState(Boolean(sessionId));

  const check = async () => {
    if (!sessionId) return;
    try {
      await confirmTopUp(sessionId);
    } catch (caught) {
      // Not confirmed yet: look again on the next tick.
      if (caught instanceof AppError && caught.code === "BALANCE_PAYMENT_UNCONFIRMED") return;
      // Anything else (a session that isn't this workspace's): stop asking.
    }
    setWaiting(false);
    await router.invalidate();
    await navigate({ search: {}, replace: true });
  };

  useEffect(() => {
    void check();
    // Once per return from Checkout.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  useLiveRefresh(check, { intervalMs: 3000, enabled: waiting });
  return waiting;
}

function AddFunds({ min, max }: { min: number; max: number }) {
  const [amount, setAmount] = useState("25");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const { url } = await startTopUp(Number(amount));
      window.location.assign(url);
    } catch (caught) {
      setError(errorText(caught));
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid justify-items-end gap-1">
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <span className="sr-only">Amount in US dollars</span>$
          <Input
            type="number"
            inputMode="numeric"
            min={min}
            max={max}
            step={1}
            required
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            className="h-8 w-24 tabular-nums"
          />
        </label>
        <Button type="submit" size="sm" disabled={pending}>
          Add funds
        </Button>
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </form>
  );
}

function ChargesCard({ first }: { first: BalanceCharges }) {
  const [older, setOlder] = useState<BalanceCharge[]>([]);
  const [next, setNext] = useState(first.next);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = [...first.charges, ...older];

  async function showOlder() {
    if (!next) return;
    setLoading(true);
    setError(null);
    try {
      const page = await readCharges(next);
      setOlder((rows) => [...rows, ...page.charges]);
      setNext(page.next);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Charges</CardTitle>
        <CardDescription>
          What each partner runner cost, newest first. The amount is the time the provider billed
          the runner for at its rate's price.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-4">
        {shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No charges yet. Each job a partner runner takes shows here once the provider reports its
            usage.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Runner</TableHead>
                <TableHead className="text-right">Billed</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((charge) => (
                <ChargeRow key={charge.id} charge={charge} />
              ))}
            </TableBody>
          </Table>
        )}
        {next && (
          <Button
            variant="outline"
            size="sm"
            className="justify-self-start"
            disabled={loading}
            onClick={() => void showOlder()}
          >
            {loading ? "Loading…" : "Show older"}
          </Button>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}

function ChargeRow({ charge }: { charge: BalanceCharge }) {
  const { run } = charge;
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap text-muted-foreground">
        {formatDateTime(charge.createdAt)}
      </TableCell>
      <TableCell className="max-w-40 truncate">
        {run ? (
          <RunLink run={run} job={run.jobId ?? undefined} className="hover:underline">
            {run.jobName ?? run.repository}
          </RunLink>
        ) : (
          <span className="text-muted-foreground">Run no longer recorded</span>
        )}
      </TableCell>
      <TableCell>
        <span className="flex items-center gap-2">
          <ProviderMark provider={charge.provider} />
          <span className="grid leading-tight">
            <span>{providerStyle(charge.provider).name}</span>
            <span className="text-xs whitespace-nowrap text-muted-foreground">
              {`${charge.rate} · ${formatMicros(charge.microsPerMinute)}/min`}
            </span>
          </span>
        </span>
      </TableCell>
      <TableCell className="text-right whitespace-nowrap tabular-nums">
        {formatBilledSeconds(charge.billedSeconds)}
      </TableCell>
      <TableCell className="text-right whitespace-nowrap tabular-nums">
        {formatMicros(charge.amountMicros)}
      </TableCell>
    </TableRow>
  );
}

function TopUpsCard({ balance }: { balance: Balance }) {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Top-ups</CardTitle>
        <CardDescription>Money added to this workspace's balance, newest first.</CardDescription>
      </CardHeader>
      <CardContent className="px-4">
        {balance.topUps.length === 0 ? (
          <p className="text-sm text-muted-foreground">No one has added money yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Added by</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {balance.topUps.map((topUp) => (
                <TableRow key={topUp.id}>
                  <TableCell className="text-muted-foreground">
                    {formatDateTime(topUp.createdAt)}
                  </TableCell>
                  <TableCell>{topUp.createdBy?.name ?? "A former member"}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatMicros(topUp.amountMicros)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
