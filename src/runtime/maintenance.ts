import { cleanupAuth } from "../auth/session.ts";
import { collectObjects } from "../dav/gc.ts";
import { readMigrationFreeze } from "../migration/state.ts";
import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";

export async function runMaintenance(
  db: MetadataDatabase,
  files: Pick<ObjectStorage, "delete">,
  time = Date.now(),
) {
  // Never collect objects or auth records while a migration freeze holds a
  // point-in-time export or an in-progress import target.
  if (await readMigrationFreeze(db)) return { collected: 0 };
  const collected = await collectObjects(db, files, time);
  await cleanupAuth(db, time);
  return { collected };
}
