// The people in the sample data (lib/sample/answers.ts). All made up: the public demo shows them,
// so no real person's name, GitHub login or machine goes in sample data (docs/demo.md).
import type { MembersData } from "@/lib/members";
import type { Session } from "@/lib/auth-client";

export const ADA = { id: "sample-ada", name: "Ada", login: "ada-acme" };
export const GRACE = { id: "sample-grace", name: "Grace", login: "grace-acme" };
const LIN = { id: "sample-lin", name: "Lin", login: "lin-acme" };

const JOINED = new Date("2026-09-14T09:00:00Z");

/** Who the sample dashboard is signed in as: an operator in the dev preview, to show Admin. */
export const SAMPLE_USER: Session["user"] = {
  id: ADA.id,
  name: ADA.name,
  email: "ada@example.com",
  emailVerified: true,
  image: null,
  createdAt: JOINED,
  updatedAt: JOINED,
  role: import.meta.env.DEMO ? null : "operator",
};

export function sampleMembers(): MembersData {
  const roles = [
    [ADA, "owner"],
    [GRACE, "admin"],
    [LIN, "member"],
  ] as const;
  return {
    members: roles.map(([{ id, name }, role], i) => ({
      id: `${id}-member`,
      userId: id,
      role,
      createdAt: new Date(JOINED.getTime() + i * 9 * 86_400_000),
      user: { id, name, email: `${name.toLowerCase()}@example.com`, image: null },
    })),
    machineCounts: { [ADA.id]: 3, [GRACE.id]: 1 },
  };
}
