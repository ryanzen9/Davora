import type { MetadataDatabase } from "../storage/types.ts";

export type MigrationFreeze = {
  kind: "export" | "import";
  reference_id: string | null;
  actor_id: string | null;
  created_at: string;
};

export async function readMigrationFreeze(db: MetadataDatabase): Promise<MigrationFreeze | null> {
  try {
    return await db
      .prepare("SELECT kind,reference_id,actor_id,created_at FROM migration_freeze WHERE id=1")
      .first<MigrationFreeze>();
  } catch {
    // Older schemas before migration 0009 have no freeze table. The deployment
    // path applies migrations before serving new code; treat missing table as unfrozen.
    return null;
  }
}

export async function writesPaused(db: MetadataDatabase): Promise<MigrationFreeze | null> {
  return readMigrationFreeze(db);
}
