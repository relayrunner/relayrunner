// Verified and Community providers, as operators label them in Admin › Providers. Lists show only
// a seal beside verified names; pages with room show a Verified or Community label. Hovering
// either lists what the provider told us in its console's Data & Compliance section.
import type { CatalogProvider, ProviderCompliance } from "@relayrunner/providers/catalog";
import { BadgeCheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";

const SOC2: Record<NonNullable<ProviderCompliance["soc2"]>, string> = {
  type_2: "Type 2",
  type_1: "Type 1",
  in_progress: "In progress",
  none: "None",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** YYYY-MM as "Mar 2022". */
export const monthYear = (value: string) =>
  `${MONTHS[Number(value.slice(5, 7)) - 1]} ${value.slice(0, 4)}`;

const regionOf = (c: Partial<ProviderCompliance>) =>
  c.region === "other" ? c.regionOther : c.region?.toUpperCase();

/**
 * What the provider has told us, row by row. A row it hasn't answered has no value and shows as
 * Unknown, so a missing answer doesn't read as the provider not having it.
 */
function factRows(c: Partial<ProviderCompliance> = {}): [string, ReactNode][] {
  const links = (
    [
      ["Privacy", c.privacyPolicyUrl],
      ["Terms", c.termsUrl],
      ["Data", c.dataPolicyUrl],
    ] as const
  ).filter(([, href]) => href);
  return [
    ["Operating since", c.operatingSince && monthYear(c.operatingSince)],
    ["SOC 2", c.soc2 && SOC2[c.soc2]],
    ["Zero data retention", c.zeroDataRetention && (c.zeroDataRetention === "yes" ? "Yes" : "No")],
    ["Region", regionOf(c)],
    [
      "Policies",
      links.length > 0 && (
        <span className="flex flex-wrap gap-x-2">
          {links.map(([label, href]) => (
            <a
              key={label}
              href={href!}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              {label}
            </a>
          ))}
        </span>
      ),
    ],
  ];
}

/** The blue check beside a verified provider's name. */
export function Seal({ className }: { className?: string }) {
  return (
    <BadgeCheckIcon
      aria-label="Verified"
      role="img"
      className={cn("size-4 shrink-0 fill-sky-500 text-background", className)}
    />
  );
}

function TrustCard({ provider }: { provider: CatalogProvider }) {
  const rows = factRows(provider.compliance);
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2 font-medium">
        {provider.trust === "verified" ? (
          <>
            <Seal />
            Verified by RelayRunner
          </>
        ) : (
          "Community runner cloud"
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd>{value || <span className="text-muted-foreground">Unknown</span>}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function WithCard({ provider, children }: { provider: CatalogProvider; children: ReactNode }) {
  return (
    <HoverCard openDelay={150}>
      <HoverCardTrigger asChild>
        <span className="inline-flex cursor-default">{children}</span>
      </HoverCardTrigger>
      <HoverCardContent className="w-80" align="start">
        <TrustCard provider={provider} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** For lists: a seal with its card when the provider is verified, else nothing. */
export function TrustSeal({ provider }: { provider: CatalogProvider }) {
  if (provider.trust !== "verified") return null;
  return (
    <WithCard provider={provider}>
      <Seal />
    </WithCard>
  );
}

/** For pages with room: Verified or Community with its card, or nothing when neither is set. */
export function TrustLabel({ provider }: { provider: CatalogProvider }) {
  if (!provider.trust) return null;
  return (
    <WithCard provider={provider}>
      {provider.trust === "verified" ? (
        <Badge variant="outline" className="gap-1 py-0.5 pl-1 text-xs">
          <BadgeCheckIcon className="!size-3.5 fill-sky-500 text-background" />
          Verified
        </Badge>
      ) : (
        <Badge variant="idle" className="py-0.5 text-xs font-normal">
          Community
        </Badge>
      )}
    </WithCard>
  );
}
