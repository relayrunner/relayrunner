import type { Client } from "pg";

/** Which database the copy goes to, or null when nothing was ever copied. */
export async function copyingTo(client: Client) {
  try {
    const { rows } = await client.query<{ copying_to: "d1" | "postgres" | null }>(
      "select copying_to from d1_copy.state",
    );
    return rows[0]?.copying_to ?? null;
  } catch (error) {
    if ((error as { code?: string }).code === UNDEFINED_TABLE) return null;
    throw error;
  }
}

const UNDEFINED_TABLE = "42P01";
