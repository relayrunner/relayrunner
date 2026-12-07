import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NoticeLine, useAccountAction } from "@/features/provider-console/actions";
import {
  getProviderAccount,
  hideListing,
  type ListingFields,
  type ProviderAccount,
  saveListing,
} from "@/lib/provider-account";
import { updateCatalogProvider } from "@/lib/provider-catalog";
import { canManage } from "@/lib/roles";

// The listing of the runner provider this workspace speaks for: what the Providers page and its
// own page say about it, and whether it's listed. The price file is on Pricing.
export const Route = createFileRoute("/_authed/_workspace/provider/$provider/listing")({
  loader: ({ context }): Promise<ProviderAccount> => getProviderAccount(context.consoleApi),
  // Another provider's console starts fresh, rather than keeping the last one's form.
  remountDeps: ({ params }) => params,
  component: ListingPage,
});

const fieldsOf = ({ provider }: ProviderAccount): ListingFields => ({
  summary: provider.summary,
  setup: provider.setup ?? "",
  dashboardUrl: provider.dashboardUrl ?? "",
  docsUrl: provider.docsUrl ?? "",
  logoUrl: provider.logoUrl ?? "",
  priceUrl: provider.priceUrl ?? "",
});

function ListingPage() {
  const { current, operatorConsole } = Route.useRouteContext();
  const [account, setAccount] = useState<ProviderAccount>(Route.useLoaderData());
  const manager = operatorConsole || canManage(current.role);
  const { provider } = account;

  // Shows what the API kept, and names the provider the new way everywhere at once.
  function apply(next: ProviderAccount) {
    setAccount(next);
    updateCatalogProvider(next.provider);
  }

  return (
    <section className="max-w-3xl">
      <PageHeader title="Listing">
        How {provider.name} shows up for people who choose where their jobs run.{" "}
        <Link
          to="/providers/$provider"
          params={{ provider: provider.id }}
          className="inline-flex items-center gap-0.5 text-go hover:text-go-hover"
        >
          See the provider page
          <ArrowRightIcon aria-hidden className="size-3" />
        </Link>
      </PageHeader>
      <div className="grid gap-8">
        <DetailsSection account={account} manager={manager} onChange={apply} />
        <VisibilitySection account={account} manager={manager} onChange={apply} />
      </div>
    </section>
  );
}

type SectionProps = {
  account: ProviderAccount;
  manager: boolean;
  onChange: (account: ProviderAccount) => void;
};

const LINKS = [
  { key: "docsUrl", label: "Docs link" },
  { key: "dashboardUrl", label: "Dashboard link" },
] as const;

function DetailsSection({ account, manager, onChange }: SectionProps) {
  const { consoleApi } = Route.useRouteContext();
  const { pending, notice, run } = useAccountAction(onChange);
  const { provider } = account;
  const [fields, setFields] = useState(() => fieldsOf(account));
  const saved = fieldsOf(account);
  const changed = (Object.keys(fields) as (keyof ListingFields)[]).some(
    (key) => fields[key] !== saved[key],
  );
  const input = (key: keyof ListingFields) => ({
    disabled: !manager,
    value: fields[key],
    onChange: (e: { target: { value: string } }) =>
      setFields((f) => ({ ...f, [key]: e.target.value })),
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(
      // The price file is Pricing's to change, so it goes back as saved.
      () => saveListing(consoleApi, { ...fields, priceUrl: saved.priceUrl }),
      (next) => {
        setFields(fieldsOf(next));
        return { ok: true, text: "Saved." };
      },
    );
  }

  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Details</h2>
      <Card className="py-4">
        <CardContent className="px-4">
          <form onSubmit={submit} className="grid gap-4 text-sm">
            <Field label="Summary" hint="One line, shown under its name.">
              <Input required maxLength={200} {...input("summary")} />
            </Field>
            <Field label="Setup step" hint="What someone does before a job can run there.">
              <Textarea rows={2} maxLength={500} {...input("setup")} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              {LINKS.map(({ key, label }) => (
                <Field key={key} label={label}>
                  <Input type="url" placeholder="https://" {...input(key)} />
                </Field>
              ))}
            </div>
            {!provider.builtIn && (
              <Field label="Logo link" hint="A square image. Leave blank for its initial.">
                <Input type="url" placeholder="https://" {...input("logoUrl")} />
              </Field>
            )}
            {manager ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={pending || !changed}>
                  Save
                </Button>
              </div>
            ) : (
              <p className="text-muted-foreground">An owner or admin can change this.</p>
            )}
            <NoticeLine notice={notice} />
          </form>
        </CardContent>
      </Card>
      <p className="text-sm text-muted-foreground">
        To change its name, labels or runner sizes, email feedback@relayrunner.app.
      </p>
    </div>
  );
}

function VisibilitySection({ account, manager, onChange }: SectionProps) {
  const { consoleApi } = Route.useRouteContext();
  const { pending, notice, run } = useAccountAction(onChange);
  const { provider } = account;
  const live = provider.status === "live";

  const hide = () => {
    if (
      !window.confirm(
        `Take ${provider.name} off the Providers page? Jobs on its labels keep working. To list it again, email us.`,
      )
    )
      return;
    void run(
      () => hideListing(consoleApi),
      () => ({ ok: true, text: "Hidden." }),
    );
  };

  return (
    <div className="grid gap-2 text-sm">
      <h2 className="text-base font-medium">On the Providers page</h2>
      <p className="text-muted-foreground">
        {live
          ? `${provider.name} is listed on the Providers page, where people can add it to their runner order.`
          : `${provider.name} isn't listed on the Providers page. Jobs on its labels still count as it. To list it, email feedback@relayrunner.app.`}
      </p>
      {live && manager && (
        <div>
          <Button variant="outline" disabled={pending} onClick={hide}>
            Hide from the Providers page
          </Button>
        </div>
      )}
      <NoticeLine notice={notice} />
    </div>
  );
}
