import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";

const GRACE_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;

/**
 * Only staged keys are eligible; never enumerate or delete arbitrary R2 keys.
 * Observe absence of D1 references twice, at least a day apart. Retirement
 * and the absence check are atomic with metadata publication. If R2 deletion
 * fails or its response is lost, the retirement marker remains for retry.
 */
export async function collectObjects(
  db: MetadataDatabase,
  files: Pick<ObjectStorage, "delete">,
  time = Date.now(),
) {
  const date = new Date(time).toISOString();
  const cutoff = new Date(time - GRACE_MS).toISOString();
  await db
    .prepare(
      "UPDATE dav_uploads SET unreferenced_at=? WHERE object_key IN (SELECT u.object_key FROM dav_uploads u WHERE u.unreferenced_at IS NULL AND u.retired_at IS NULL AND u.created_at<? AND NOT EXISTS(SELECT 1 FROM dav_resources r WHERE r.object_key=u.object_key) LIMIT ?)",
    )
    .bind(date, cutoff, BATCH)
    .run();
  const { results } = await db
    .prepare(
      "UPDATE dav_uploads SET retired_at=COALESCE(retired_at,?) WHERE object_key IN (SELECT u.object_key FROM dav_uploads u WHERE u.unreferenced_at<=? AND NOT EXISTS(SELECT 1 FROM dav_resources r WHERE r.object_key=u.object_key) ORDER BY u.unreferenced_at LIMIT ?) RETURNING object_key,cleanup_generation",
    )
    .bind(date, cutoff, BATCH)
    .all<{ object_key: string; cleanup_generation: number }>();
  if (results.length === 0) return 0;
  // Retirement prevents late upload publication. Keep the markers permanently
  // (small tombstones), so an arbitrarily delayed put cannot become visible.
  // Retrying R2 delete is idempotent. Clear only the collection candidate field
  // on success; a retired marker is never accepted by Store.commit.
  await files.delete(results.map((r) => r.object_key));
  // Do not clear a newer requeue marker if a late upload finished during this delete.
  // Two bind variables per row: split at 50 to honor D1's 100-parameter limit.
  for (let offset = 0; offset < results.length; offset += 50) {
    const page = results.slice(offset, offset + 50);
    await db
      .prepare(
        "UPDATE dav_uploads SET unreferenced_at=NULL WHERE retired_at IS NOT NULL AND (object_key,cleanup_generation) IN (VALUES " +
          page.map(() => "(?,?)").join(",") +
          ")",
      )
      .bind(...page.flatMap((r) => [r.object_key, r.cleanup_generation]))
      .run();
  }
  return results.length;
}
