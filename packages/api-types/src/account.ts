/**
 * What deleting an account deletes and what it leaves (apps/api/src/account-deletion.ts), for the
 * dashboard's confirm dialog.
 */
export type AccountDeletionPlan = {
  /** Their own GitHub account's workspace: deleted, with the App uninstalled there. */
  deleted: { id: string; name: string }[];
  /**
   * Organization workspaces nobody else has signed in to. An owner or admin there (`canDelete`)
   * chooses to delete each one, uninstalling the App from the org, or keep it for the org. One
   * they can't delete holds the account back until someone else signs in or the App goes.
   */
  lastMember: { id: string; name: string; canDelete: boolean }[];
  /** Organization workspaces with other members: they leave, the workspace stays. */
  kept: { id: string; name: string }[];
  /**
   * Workspaces from `deleted` and `lastMember` whose paid plan still renews. Deleting the account
   * would leave nobody to cancel it, so these hold the account back until the plan is canceled.
   */
  renewing: { id: string; name: string }[];
  /** Connected machines they own and haven't removed: their tokens stop working. */
  machines: number;
};
