import {
  NO_COMPLIANCE,
  type ProviderCompliance,
  type ProviderRegion,
  type Soc2Status,
  type ZeroDataRetention,
} from "@relayrunner/providers/catalog";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { type FormEvent, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { NoticeLine, useAccountAction } from "@/features/provider-console/actions";
import {
  getProviderAccount,
  hideListing,
  type ListingFields,
  type ProviderAccount,
  saveCompliance,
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
        <ComplianceSection account={account} manager={manager} onChange={apply} />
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

// The form's copy of the compliance fields: blank text and "unset" where the provider hasn't said.
type ComplianceForm = {
  dataPolicyUrl: string;
  privacyPolicyUrl: string;
  termsUrl: string;
  zeroDataRetention: ZeroDataRetention | "unset";
  soc2: Soc2Status | "unset";
  region: ProviderRegion | "unset";
  regionOther: string;
  subprocessors: string;
  /** YYYY and MM, blank when unset. */
  sinceYear: string;
  sinceMonth: string;
};

const complianceOf = ({ provider }: ProviderAccount): ComplianceForm => {
  const c = provider.compliance ?? NO_COMPLIANCE;
  return {
    dataPolicyUrl: c.dataPolicyUrl ?? "",
    privacyPolicyUrl: c.privacyPolicyUrl ?? "",
    termsUrl: c.termsUrl ?? "",
    zeroDataRetention: c.zeroDataRetention ?? "unset",
    soc2: c.soc2 ?? "unset",
    region: c.region ?? "unset",
    regionOther: c.regionOther ?? "",
    subprocessors: c.subprocessors ?? "",
    sinceYear: c.operatingSince?.slice(0, 4) ?? "",
    sinceMonth: c.operatingSince?.slice(5, 7) ?? "",
  };
};

const toCompliance = (form: ComplianceForm): ProviderCompliance => ({
  dataPolicyUrl: form.dataPolicyUrl || null,
  privacyPolicyUrl: form.privacyPolicyUrl || null,
  termsUrl: form.termsUrl || null,
  zeroDataRetention: form.zeroDataRetention === "unset" ? null : form.zeroDataRetention,
  soc2: form.soc2 === "unset" ? null : form.soc2,
  region: form.region === "unset" ? null : form.region,
  regionOther: form.region === "other" ? form.regionOther || null : null,
  subprocessors: form.subprocessors || null,
  operatingSince: form.sinceYear && form.sinceMonth ? `${form.sinceYear}-${form.sinceMonth}` : null,
});

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
].map((label, i) => ({ value: String(i + 1).padStart(2, "0"), label }));
// This year back to 1990, newest first.
const YEARS = Array.from({ length: new Date().getFullYear() - 1989 }, (_, i) =>
  String(new Date().getFullYear() - i),
);

const POLICY_LINKS = [
  { key: "dataPolicyUrl", label: "Data policy link" },
  { key: "privacyPolicyUrl", label: "Privacy policy link" },
  { key: "termsUrl", label: "Terms of service link" },
] as const;

const ZDR_OPTIONS: { value: ComplianceForm["zeroDataRetention"]; label: string }[] = [
  { value: "unset", label: "Not set" },
  { value: "yes", label: "Yes, no code, logs or artifacts retained" },
  { value: "no", label: "No" },
];

const SOC2_OPTIONS: { value: ComplianceForm["soc2"]; label: string }[] = [
  { value: "unset", label: "Not set" },
  { value: "type_2", label: "Type 2" },
  { value: "type_1", label: "Type 1" },
  { value: "in_progress", label: "In progress" },
  { value: "none", label: "None" },
];

const REGION_OPTIONS: { value: ComplianceForm["region"]; label: string }[] = [
  { value: "unset", label: "Not set" },
  { value: "us", label: "US" },
  { value: "eu", label: "EU" },
  { value: "other", label: "Other" },
];

function ComplianceSection({ account, manager, onChange }: SectionProps) {
  const { consoleApi } = Route.useRouteContext();
  const { pending, notice, run } = useAccountAction(onChange);
  const [form, setForm] = useState(() => complianceOf(account));
  const saved = complianceOf(account);
  const changed = (Object.keys(form) as (keyof ComplianceForm)[]).some(
    (key) => form[key] !== saved[key],
  );
  const set = <K extends keyof ComplianceForm>(key: K, value: ComplianceForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  // Operating since needs both its month and its year, or neither.
  const halfDate = !form.sinceMonth !== !form.sinceYear;

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(
      () => saveCompliance(consoleApi, toCompliance(form)),
      (next) => {
        setForm(complianceOf(next));
        return { ok: true, text: "Saved." };
      },
    );
  }

  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Data &amp; Compliance</h2>
      <Card className="py-4">
        <CardContent className="px-4">
          <form onSubmit={submit} className="grid gap-4 text-sm">
            <div className="grid gap-3 sm:grid-cols-3">
              {POLICY_LINKS.map(({ key, label }) => (
                <Field key={key} label={label}>
                  <Input
                    type="url"
                    placeholder="https://"
                    maxLength={500}
                    disabled={!manager}
                    value={form[key]}
                    onChange={(e) => set(key, e.target.value)}
                  />
                </Field>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Zero data retention">
                <Select
                  disabled={!manager}
                  value={form.zeroDataRetention}
                  onValueChange={(value) =>
                    set("zeroDataRetention", value as ComplianceForm["zeroDataRetention"])
                  }
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ZDR_OPTIONS.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="SOC 2">
                <Select
                  disabled={!manager}
                  value={form.soc2}
                  onValueChange={(value) => set("soc2", value as ComplianceForm["soc2"])}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SOC2_OPTIONS.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Region">
                <Select
                  disabled={!manager}
                  value={form.region}
                  onValueChange={(value) => set("region", value as ComplianceForm["region"])}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {REGION_OPTIONS.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {form.region === "other" && (
                <Field label="Other region">
                  <Input
                    required
                    maxLength={100}
                    placeholder="Asia Pacific"
                    disabled={!manager}
                    value={form.regionOther}
                    onChange={(e) => set("regionOther", e.target.value)}
                  />
                </Field>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Operating since">
                <div className="flex gap-2">
                  <Select
                    disabled={!manager}
                    value={form.sinceMonth || "unset"}
                    onValueChange={(value) => set("sinceMonth", value === "unset" ? "" : value)}
                  >
                    <SelectTrigger className="w-full" aria-label="Month">
                      <SelectValue placeholder="Month" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="unset">Month</SelectItem>
                      {MONTHS.map(({ value, label }) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Select
                    disabled={!manager}
                    value={form.sinceYear || "unset"}
                    onValueChange={(value) => set("sinceYear", value === "unset" ? "" : value)}
                  >
                    <SelectTrigger className="w-full" aria-label="Year">
                      <SelectValue placeholder="Year" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="unset">Year</SelectItem>
                      {YEARS.map((year) => (
                        <SelectItem key={year} value={year}>
                          {year}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </Field>
            </div>
            <Field label="Subprocessors">
              <Textarea
                rows={4}
                maxLength={2000}
                placeholder="One per line"
                disabled={!manager}
                value={form.subprocessors}
                onChange={(e) => set("subprocessors", e.target.value)}
              />
            </Field>
            {manager ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={pending || !changed || halfDate}>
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
