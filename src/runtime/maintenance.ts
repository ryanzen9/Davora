import { cleanupAuth } from "../auth/session.ts";
import { collectObjects } from "../dav/gc.ts";
import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";

export async function runMaintenance(
  db: MetadataDatabase,
  files: Pick<ObjectStorage, "delete">,
  time = Date.now(),
) {
  const collected = await collectObjects(db, files, time);
  await cleanupAuth(db, time);
  return { collected };
}
