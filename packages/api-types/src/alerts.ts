/** Something wrong in a workspace now that its owners and admins are emailed about. */
export interface OpenAlert {
  /** What kind of problem, such as "provider-stalled", "jobs-waiting" or "runner-offline". */
  kind: string;
  /** The problem in a few words, as its email's subject says it. */
  title: string;
  /** What it does and how to fix it. */
  detail: string;
  /** When it started, as an ISO time. */
  since: string;
  /** The dashboard page that helps fix it. */
  url: string;
}
