/** After a deploy, an open tab can ask for code by a file name that no longer exists. */
export const isStaleBuild = (error: unknown) =>
  error instanceof Error &&
  /dynamically imported module|Importing a module script failed|error loading dynamically/i.test(
    error.message,
  );

export const STALE_BUILD = "RelayRunner was updated. Reload to get the latest version.";
