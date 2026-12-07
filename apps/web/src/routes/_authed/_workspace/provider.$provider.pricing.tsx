import { dayMs, PRICE_FILE_PATH, priceAt, type RatePrices, rateText } from "@relayrunner/providers";
import { createFileRoute } from "@tanstack/react-router";
import { ArrowUpRightIcon, CircleAlertIcon, ShieldCheckIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { PageHeader } from "@/components/page-header";
import { DOCS_URL } from "@/components/site-footer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { NoticeLine, useAccountAction } from "@/features/provider-console/actions";
import { timeAgo } from "@/lib/activity";
import {
  checkPriceFile,
  getProviderAccount,
  type ProviderAccount,
  saveListing,
} from "@/lib/provider-account";
import { canManage } from "@/lib/roles";

// The provider's prices: the price file it publishes on its own site, which the daily price check
// reads (apps/api/src/providers/prices/price-check.ts), the prices in use now, and changes that
// wait for an operator.
export const Route = createFileRoute("/_authed/_workspace/provider/$provider/pricing")({
  loader: ({ context }): Promise<ProviderAccount> => getProviderAccount(context.consoleApi),
  // Another provider's console starts fresh, rather than keeping the last one's form.
  remountDeps: ({ params }) => params,
  component: PricingPage,
});

function PricingPage() {
  const { current, operatorConsole } = Route.useRouteContext();
  const [account, setAccount] = useState<ProviderAccount>(Route.useLoaderData());
  const manager = operatorConsole || canManage(current.role);
  const { provider, prices, waiting } = account;

  return (
    <section className="max-w-3xl">
      <PageHeader title="Pricing">
        Publish {provider.name}'s prices as a file on your own site. RelayRunner reads it every day
        to show what a job costs on your runners.
      </PageHeader>
      <div className="grid gap-8">
        <PriceFileSection account={account} manager={manager} onChange={setAccount} />
        {provider.priceUrl ? (
          <>
            <PricesSection prices={prices} />
            {waiting.length > 0 && <WaitingSection account={account} />}
          </>
        ) : (
          <FormatSection prices={prices} />
        )}
      </div>
    </section>
  );
}

function PriceFileSection({
  account,
  manager,
  onChange,
}: {
  account: ProviderAccount;
  manager: boolean;
  onChange: (account: ProviderAccount) => void;
}) {
  const { consoleApi } = Route.useRouteContext();
  const { pending, notice, run } = useAccountAction(onChange);
  const { provider } = account;
  const saved = provider.priceUrl ?? "";
  const [url, setUrl] = useState(saved);
  const trimmed = url.trim();
  const edited = trimmed !== saved;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!edited) {
      void run(() => checkPriceFile(consoleApi), readNotice);
      return;
    }
    void run(
      async () => {
        const next = await saveListing(consoleApi, {
          summary: provider.summary,
          setup: provider.setup ?? "",
          dashboardUrl: provider.dashboardUrl ?? "",
          docsUrl: provider.docsUrl ?? "",
          logoUrl: provider.logoUrl ?? "",
          priceUrl: trimmed,
        });
        // A new file is read straight away; a removed one has nothing to read.
        return trimmed ? checkPriceFile(consoleApi) : next;
      },
      (next) => {
        setUrl(next.provider.priceUrl ?? "");
        return trimmed ? readNotice(next) : { ok: true, text: "Removed." };
      },
    );
  }

  const label = !saved ? "Add" : !edited ? "Read now" : trimmed ? "Save and read" : "Remove";

  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Price file</h2>
      <Card className="py-4">
        <CardContent className="grid gap-4 px-4 text-sm">
          <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
            <Input
              type="url"
              aria-label="Price file link"
              spellCheck={false}
              disabled={!manager}
              className="min-w-0 flex-1 basis-64 font-mono text-[13px]"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={`https://example.com${PRICE_FILE_PATH}`}
            />
            {manager && (
              <Button
                type="submit"
                variant={saved && !edited ? "outline" : "default"}
                disabled={pending || (!saved && !trimmed)}
              >
                {label}
              </Button>
            )}
          </form>
          {saved && <CheckStatus account={account} />}
          {!manager && <p className="text-muted-foreground">An owner or admin can change this.</p>}
          <NoticeLine notice={notice} />
          <a
            href={`${DOCS_URL}/providers/publish-prices`}
            className="inline-flex w-fit items-center gap-0.5 text-go hover:text-go-hover"
          >
            How to publish a price file
            <ArrowUpRightIcon aria-hidden className="size-3" />
          </a>
        </CardContent>
      </Card>
    </div>
  );
}

// A failed read already shows in the status line, so only a good one adds a note.
const readNotice = (next: ProviderAccount) =>
  next.check?.error ? null : { ok: true, text: "Read it. Changes under 2x apply right away." };

function CheckStatus({ account: { check } }: { account: ProviderAccount }) {
  if (!check) return <p className="text-muted-foreground">Not read yet.</p>;
  const when = timeAgo(check.checkedAt);
  return check.error ? (
    <p className="flex items-start gap-1.5 text-destructive">
      <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span>
        Couldn't read it {when}: {check.error}. Prices stay as they were until a read works.
      </span>
    </p>
  ) : (
    // A good read of the file on the provider's own site is what verifies it.
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Badge variant="go">
        <ShieldCheckIcon aria-hidden className="text-go" />
        Verified
      </Badge>
      <span className="text-muted-foreground">Read {when}</span>
    </div>
  );
}

/** The next price a rate has announced, after the one in use now. */
const upcoming = (history: RatePrices["history"], now = Date.now()) =>
  history.find((row) => dayMs(row.from) > now);

function PricesSection({ prices }: { prices: RatePrices[] }) {
  const priced = prices.filter((rate) => rate.history.length > 0);
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 className="text-base font-medium">Prices in use</h2>
        <span className="text-sm text-muted-foreground">Per minute</span>
      </div>
      {priced.length === 0 ? (
        <p className="text-sm text-muted-foreground">No prices yet.</p>
      ) : (
        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Rate</TableHead>
                <TableHead className="hidden sm:table-cell">Charged per</TableHead>
                <TableHead className="pr-4 text-right">Price</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {priced.map(({ rate, per, history }) => {
                const next = upcoming(history);
                return (
                  <TableRow key={rate}>
                    <TableCell className="pl-4 font-mono text-[13px]">
                      {rate}
                      {per === "vcpu" && (
                        <span className="block font-sans text-xs text-muted-foreground sm:hidden">
                          Per vCPU
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground sm:table-cell">
                      {per === "vcpu" ? "vCPU" : "Runner"}
                    </TableCell>
                    <TableCell className="pr-4 text-right tabular-nums">
                      {rateText(priceAt(history)?.usd ?? null)}
                      {next && (
                        <span className="block text-xs text-muted-foreground">
                          {rateText(next.usd)} from {next.from}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function WaitingSection({ account: { prices, waiting } }: { account: ProviderAccount }) {
  const now = (rate: string) => {
    const history = prices.find((r) => r.rate === rate)?.history ?? [];
    return priceAt(history)?.usd ?? null;
  };
  return (
    <div className="grid gap-2 text-sm">
      <h2 className="text-base font-medium">Waiting for review</h2>
      <p className="text-muted-foreground">
        A change of 2x or more, or one dated in the past, waits for someone at RelayRunner to look.
        Until then the old price stays in use.
      </p>
      <Card className="gap-0 divide-y divide-border py-0">
        {waiting.map(({ rate, usd, from }) => {
          const was = now(rate);
          return (
            <div
              key={`${rate}:${from}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
            >
              <span className="font-mono text-[13px]">{rate}</span>
              <span className="tabular-nums text-muted-foreground">
                {was !== null && <>{rateText(was)} → </>}
                <span className="text-foreground">{rateText(usd)}</span>
              </span>
              <span className="text-muted-foreground">from {from}</span>
              <Badge variant="run" className="ml-auto">
                In review
              </Badge>
            </div>
          );
        })}
      </Card>
    </div>
  );
}

const SAMPLE_RATES = [
  { rate: "linux", per: "runner", usd: "0.004" },
  { rate: "arm", per: "runner", usd: "0.003" },
] as const;

/** The file's shape, filled with up to three of the provider's own rates and prices. */
function priceFileExample(prices: RatePrices[]) {
  const own = prices.flatMap(({ rate, per, history }) => {
    const usd = priceAt(history)?.usd;
    return usd === undefined ? [] : [{ rate, per, usd: String(usd) }];
  });
  const rows = own.length > 0 ? own.slice(0, 3) : SAMPLE_RATES;
  return JSON.stringify(
    {
      $schema: "https://relayrunner.dev/schemas/runner-prices.json",
      version: 1,
      prices: rows.map(({ rate, per, usd }) => ({ rate, per, usd_per_minute: usd })),
    },
    null,
    2,
  );
}

function FormatSection({ prices }: { prices: RatePrices[] }) {
  return (
    <div className="grid gap-2 text-sm">
      <h2 className="text-base font-medium">File format</h2>
      <p className="text-muted-foreground">
        Serve it at <span className="font-mono text-[13px]">{PRICE_FILE_PATH}</span>. Add a{" "}
        <span className="font-mono">from</span> day to announce a change ahead of time.
      </p>
      <CodeBlock lang="json" code={priceFileExample(prices)} />
    </div>
  );
}
