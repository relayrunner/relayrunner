import { createFileRoute, useRouter } from "@tanstack/react-router";
import { AppError } from "@relayrunner/errors";
import { PlusIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { AutoTopUpCard } from "@/components/auto-top-up-card";
import { PageHeader } from "@/components/page-header";
import { ProviderMark, providerStyle, TILE } from "@/components/providers";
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
  type BalanceLedger,
  confirmSavedCard,
  confirmTopUp,
  formatBilledSeconds,
  formatMicros,
  formatSignedMicros,
  type LedgerAdjustment,
  type LedgerCharge,
  type LedgerEntry,
  type LedgerHold,
  type LedgerTopUp,
  readBalance,
  readLedger,
  startTopUp,
} from "@/lib/balance";
import { requireFlagRoute } from "@/lib/flags";
import { useLiveRefresh } from "@/lib/live-refresh";
import { cn } from "@/lib/utils";
import { canManage } from "@/lib/roles";
import { formatDateTime } from "@/lib/time-zone";

export const Route = createFileRoute("/_authed/_workspace/settings/balance")({
  // Back from Stripe Checkout with ?session_id=cs_… after a top-up, or ?setup_session_id=cs_… after
  // saving a card for auto top-up (routes/balance.ts in the API).
  validateSearch: (
    search: Record<string, unknown>,
  ): { session_id?: string; setup_session_id?: string } => ({
    ...(typeof search.session_id === "string" && { session_id: search.session_id }),
    ...(typeof search.setup_session_id === "string" && {
      setup_session_id: search.setup_session_id,
    }),
  }),
  beforeLoad: requireFlagRoute("provider-api"),
  // Only owners and admins may read it; members see a note instead.
  loader: async ({ context }) => {
    if (!canManage(context.current.role)) return null;
    const [balance, ledger] = await Promise.all([readBalance(), readLedger()]);
    return { balance, ledger };
  },
  component: BalancePage,
});

const ledgerKey = (entry: LedgerEntry | undefined) =>
  entry ? `${entry.kind}.${entry.id}` : "none";

function BalancePage() {
  const data = Route.useLoaderData();

  return (
    <section>
      <PageHeader title="Balance">
        Money you add here pays for jobs that run on partner runners. You pay by card through
        Stripe, from $1 to $500 at a time.
      </PageHeader>
      <div className="grid gap-4">
        {data ? (
          <>
            <BalanceCard balance={data.balance} />
            <AutoTopUpSection balance={data.balance} />
            <LedgerCard
              // A fresh first page, such as after a top-up, starts the list over.
              key={ledgerKey(data.ledger.entries[0])}
              first={data.ledger}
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
          {balance.heldMicros > 0 && (
            <p className="text-sm text-muted-foreground tabular-nums">
              {`${formatMicros(balance.heldMicros)} held · ${formatMicros(balance.spendableMicros)} available`}
            </p>
          )}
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

function AutoTopUpSection({ balance }: { balance: Balance }) {
  const saving = useReturnFromSaveCard();
  return (
    <AutoTopUpCard
      autoTopUp={balance.autoTopUp}
      min={balance.minTopUpUsd}
      max={balance.maxTopUpUsd}
      saving={saving}
    />
  );
}

/**
 * Back from saving a card: asks the API to keep it, since the webhook may not have arrived, and
 * again every few seconds until Stripe confirms it. Answers whether it's still waiting.
 */
function useReturnFromSaveCard() {
  const { setup_session_id: sessionId } = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const [waiting, setWaiting] = useState(Boolean(sessionId));

  const check = async () => {
    if (!sessionId) return;
    try {
      await confirmSavedCard(sessionId);
    } catch (caught) {
      if (caught instanceof AppError && caught.code === "AUTO_TOP_UP_CARD_UNCONFIRMED") return;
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

function LedgerCard({ first }: { first: BalanceLedger }) {
  const [older, setOlder] = useState<LedgerEntry[]>([]);
  const [next, setNext] = useState(first.next);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = [...first.entries, ...older];

  async function showOlder() {
    if (!next) return;
    setLoading(true);
    setError(null);
    try {
      const page = await readLedger(next);
      setOlder((rows) => [...rows, ...page.entries]);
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
        <CardTitle className="text-sm">Transactions</CardTitle>
        <CardDescription>
          Top-ups and partner runner charges, newest first. A charge is the time the provider billed
          the runner for, at its rate's price.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-4">
        {shown.length === 0 && first.held.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No transactions yet. A top-up shows here once Stripe confirms it, and each job a partner
            runner takes shows once the provider reports its usage.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Description</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead className="text-right">Balance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {first.held.map((hold) => (
                <HeldRow key={`hold.${hold.id}`} hold={hold} />
              ))}
              {shown.map((entry) => (
                <LedgerRow key={ledgerKey(entry)} entry={entry} />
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

function LedgerRow({ entry }: { entry: LedgerEntry }) {
  return (
    <TableRow>
      <TableCell className="whitespace-nowrap text-muted-foreground">
        {formatDateTime(entry.createdAt)}
      </TableCell>
      <TableCell className="max-w-64">
        {entry.kind === "charge" ? (
          <ChargeDescription charge={entry} />
        ) : entry.kind === "adjustment" ? (
          <AdjustmentDescription adjustment={entry} />
        ) : (
          <TopUpDescription topUp={entry} />
        )}
      </TableCell>
      <TableCell className="text-right whitespace-nowrap tabular-nums">
        <span className="grid leading-tight">
          <span className={cn(entry.amountMicros > 0 && "text-emerald-600 dark:text-emerald-400")}>
            {formatSignedMicros(entry.amountMicros)}
          </span>
          {entry.kind === "charge" && (
            <span className="text-xs text-muted-foreground">
              {`${formatBilledSeconds(entry.billedSeconds)} at ${formatMicros(entry.microsPerMinute)}/min`}
            </span>
          )}
        </span>
      </TableCell>
      <TableCell className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
        {formatMicros(entry.balanceAfterMicros)}
      </TableCell>
    </TableRow>
  );
}

/** Money set aside for a partner runner that hasn't finished. It isn't on the balance yet. */
function HeldRow({ hold }: { hold: LedgerHold }) {
  const { run } = hold;
  return (
    <TableRow className="text-muted-foreground">
      <TableCell className="whitespace-nowrap">{formatDateTime(hold.createdAt)}</TableCell>
      <TableCell className="max-w-64">
        <span className="flex items-center gap-2">
          <ProviderMark provider={hold.provider} />
          <span className="grid min-w-0 leading-tight">
            {run ? (
              <RunLink
                run={run}
                job={run.jobId ?? undefined}
                className="truncate text-foreground hover:underline"
              >
                {run.jobName ?? run.repository}
              </RunLink>
            ) : (
              <span>Waiting for the job</span>
            )}
            <span className="truncate text-xs">{providerStyle(hold.provider).name}</span>
          </span>
        </span>
      </TableCell>
      <TableCell className="text-right whitespace-nowrap tabular-nums">
        <span className="grid leading-tight">
          <span>{formatSignedMicros(0 - hold.amountMicros)}</span>
          <span className="text-xs">Held</span>
        </span>
      </TableCell>
      <TableCell />
    </TableRow>
  );
}

/** The job a charge paid for, and the provider and rate that ran it. */
function ChargeDescription({ charge }: { charge: LedgerCharge }) {
  const { run } = charge;
  return (
    <span className="flex items-center gap-2">
      <ProviderMark provider={charge.provider} />
      <span className="grid min-w-0 leading-tight">
        {run ? (
          <RunLink run={run} job={run.jobId ?? undefined} className="truncate hover:underline">
            {run.jobName ?? run.repository}
          </RunLink>
        ) : (
          <span className="text-muted-foreground">No run on record</span>
        )}
        <span className="truncate text-xs text-muted-foreground">
          {[providerStyle(charge.provider).name, charge.machine].filter(Boolean).join(" · ")}
        </span>
      </span>
    </span>
  );
}

function TopUpDescription({ topUp }: { topUp: LedgerTopUp }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className={cn(TILE, "size-5 rounded-[5px] bg-muted text-muted-foreground")}>
        <PlusIcon className="size-3" />
      </span>
      <span className="grid leading-tight">
        <span>{topUp.granted ? "Credit" : topUp.auto ? "Auto top-up" : "Top-up"}</span>
        <span className="text-xs text-muted-foreground">
          {topUp.granted
            ? "From RelayRunner"
            : topUp.auto
              ? "Charged to the saved card"
              : `Added by ${topUp.createdBy?.name ?? "a former member"}`}
        </span>
      </span>
    </span>
  );
}

const ADJUSTMENT_TEXT: Record<LedgerAdjustment["reason"], { title: string; detail: string }> = {
  refund: { title: "Refund", detail: "A top-up was refunded to its card" },
  dispute: { title: "Dispute", detail: "A top-up's payment was disputed" },
  dispute_won: { title: "Dispute won", detail: "The disputed payment came back" },
};

/** A top-up's refund or dispute taking its money off the balance, or a won dispute putting it back. */
function AdjustmentDescription({ adjustment }: { adjustment: LedgerAdjustment }) {
  const text = ADJUSTMENT_TEXT[adjustment.reason];
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className={cn(TILE, "size-5 rounded-[5px] bg-muted text-muted-foreground")}>
        <Undo2Icon className="size-3" />
      </span>
      <span className="grid leading-tight">
        <span>{text.title}</span>
        <span className="text-xs text-muted-foreground">{text.detail}</span>
      </span>
    </span>
  );
}
