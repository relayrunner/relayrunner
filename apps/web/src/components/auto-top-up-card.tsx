import { CreditCardIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { errorText } from "@/lib/api";
import { type AutoTopUp, removeSavedCard, saveAutoTopUp, startSaveCard } from "@/lib/balance";
import { formatDate } from "@/lib/time-zone";

const BRANDS: Record<string, string> = {
  amex: "American Express",
  diners: "Diners Club",
  discover: "Discover",
  jcb: "JCB",
  mastercard: "Mastercard",
  unionpay: "UnionPay",
  visa: "Visa",
};

const usd = (value: number) =>
  value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

type SavedCard = NonNullable<AutoTopUp["card"]>;
const cardName = (card: SavedCard) => `${BRANDS[card.brand] ?? "Card"} ending ${card.last4}`;

/**
 * Auto top-up on Settings › Balance: one line saying what it does, and a dialog to change it.
 * `saving` is true while the page checks a card just saved through Checkout.
 */
export function AutoTopUpCard({
  autoTopUp: loaded,
  min,
  max,
  saving,
}: {
  autoTopUp: AutoTopUp;
  min: number;
  max: number;
  saving: boolean;
}) {
  const [saved, setSaved] = useState(loaded);
  const [open, setOpen] = useState(false);
  const [prevLoaded, setPrevLoaded] = useState(loaded);
  // A fresh load (after saving a card) replaces what's shown.
  if (loaded !== prevLoaded) {
    setPrevLoaded(loaded);
    setSaved(loaded);
  }

  const failed = saved.failure && !saved.enabled ? saved.failure : null;
  return (
    <Card className="py-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3 px-4">
        <div className="grid gap-1 text-sm">
          <CardTitle className="text-sm">Auto top-up</CardTitle>
          <p className="text-muted-foreground tabular-nums">
            {saving
              ? "Checking the card you saved…"
              : saved.enabled && saved.card
                ? `Adds ${usd(saved.amountUsd)} when the available balance falls below ${usd(saved.thresholdUsd)} · ${cardName(saved.card)}`
                : "Off"}
          </p>
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild>
            <Button variant="outline" size="sm" disabled={saving}>
              {saved.card ? "Manage" : "Set up"}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <AutoTopUpForm
              saved={saved}
              min={min}
              max={max}
              onSaved={(next) => {
                setSaved(next);
                setOpen(false);
              }}
              onCardRemoved={setSaved}
            />
          </DialogContent>
        </Dialog>
      </CardHeader>
      {failed && (
        <p className="mx-4 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
          <span className="font-medium">Auto top-up turned off on {formatDate(failed.at)}.</span>{" "}
          {failed.kind === "action_required"
            ? "Your bank asked you to confirm the payment. Add funds once to confirm the card, then turn auto top-up back on."
            : failed.kind === "reversed"
              ? `${failed.message} Its money came off the balance. Turn auto top-up back on when you want it to charge the card again.`
              : `${failed.message} Save another card, or fix this one with your bank, then turn auto top-up back on.`}
        </p>
      )}
    </Card>
  );
}

/** The dialog's body. It mounts on open, so it starts from what's saved each time. */
function AutoTopUpForm({
  saved,
  min,
  max,
  onSaved,
  onCardRemoved,
}: {
  saved: AutoTopUp;
  min: number;
  max: number;
  onSaved: (next: AutoTopUp) => void;
  onCardRemoved: (next: AutoTopUp) => void;
}) {
  // A first setup with a card on file starts switched on.
  const [enabled, setEnabled] = useState(saved.enabled || (!saved.failure && saved.card !== null));
  const [threshold, setThreshold] = useState(String(saved.thresholdUsd));
  const [amount, setAmount] = useState(String(saved.amountUsd));
  const [pending, setPending] = useState<"save" | "card" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "save" | "card" | "remove", action: () => Promise<void>) {
    setPending(kind);
    setError(null);
    try {
      await action();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPending(null);
    }
  }

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run("save", async () => {
      onSaved(
        await saveAutoTopUp({
          enabled,
          thresholdUsd: Number(threshold),
          amountUsd: Number(amount),
        }),
      );
    });
  };
  const saveCard = () =>
    run("card", async () => {
      const { url } = await startSaveCard();
      window.location.assign(url);
      // Stays pending while the browser leaves for Stripe.
      await new Promise(() => undefined);
    });
  const remove = () =>
    run("remove", async () => {
      const next = await removeSavedCard();
      setEnabled(false);
      onCardRemoved(next);
    });

  const card = saved.card;
  return (
    <form onSubmit={save} className="grid gap-5 text-sm">
      <DialogHeader>
        <DialogTitle>Auto top-up</DialogTitle>
      </DialogHeader>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5">
        {card ? (
          <span className="flex items-center gap-2">
            <CreditCardIcon aria-hidden className="size-4 text-muted-foreground" />
            <span>
              {cardName(card)}
              <span className="text-muted-foreground">
                {` · expires ${String(card.expMonth).padStart(2, "0")}/${String(card.expYear).slice(-2)}`}
              </span>
            </span>
          </span>
        ) : (
          <span className="text-muted-foreground">No card saved</span>
        )}
        <div className="flex gap-2">
          {card && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending !== null}
              onClick={() => void remove()}
            >
              Remove
            </Button>
          )}
          <Button
            type="button"
            variant={card ? "outline" : "default"}
            size="sm"
            disabled={pending !== null}
            onClick={() => void saveCard()}
          >
            {card ? "Replace card" : "Save a card"}
          </Button>
        </div>
      </div>

      <fieldset disabled={!card || pending !== null} className="grid gap-3 disabled:opacity-60">
        <label className="flex cursor-pointer items-center gap-3">
          <input
            type="checkbox"
            className="size-4 accent-[var(--color-go)]"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span className="font-medium">Top up automatically</span>
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <DollarInput
            label="When available falls below"
            value={threshold}
            onChange={setThreshold}
            min={0}
            max={saved.maxThresholdUsd}
          />
          <DollarInput label="Add" value={amount} onChange={setAmount} min={min} max={max} />
        </div>
      </fieldset>

      <p className="text-xs text-muted-foreground tabular-nums">
        {`${usd(saved.monthUsd)} of ${usd(saved.monthMaxUsd)} topped up automatically this month`}
      </p>
      {error && <p className="text-xs text-destructive">{error}</p>}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="ghost">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={!card || pending !== null}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

function DollarInput({
  label,
  value,
  onChange,
  min,
  max,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min: number;
  max: number;
}) {
  return (
    <label className="grid gap-1.5">
      <span className="text-muted-foreground">{label}</span>
      <span className="relative">
        <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground">
          $
        </span>
        <Input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          required
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="pl-6 tabular-nums"
        />
      </span>
    </label>
  );
}
