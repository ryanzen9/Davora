import type { DatabaseStatement, MetadataDatabase } from "../storage/types.ts";
import { normalizePath } from "../auth/paths.ts";
import { validUsername } from "../auth/credentials.ts";
import { sha256Hex } from "./sha256.ts";

export const ARCHIVE_FORMAT = "davora-archive";
export const ARCHIVE_VERSION = 1;
export const METADATA_FORMAT = "davora-metadata";
export const METADATA_VERSION = 1;
export const SCHEMA_VERSION = 1;

export type ArchiveObject = {
  key: string;
  size: number;
  sha256: string;
  contentType: string | null;
};

export type ArchiveStats = {
  users: number;
  resources: number;
  files: number;
  directories: number;
  totalBytes: number;
  changes: number;
  objectCount: number;
  objectBytes: number;
};

export type ArchiveManifest = {
  format: typeof ARCHIVE_FORMAT;
  version: typeof ARCHIVE_VERSION;
  archiveId: string;
  createdAt: string;
  generator: { name: string; version: string; schemaVersion: number };
  source: { label: string | null };
  metadata: { file: string; sha256: string; bytes: number };
  stats: ArchiveStats;
  objects: ArchiveObject[];
};

export type MetadataTables = {
  users: Record<string, unknown>[];
  credentials: Record<string, unknown>[];
  directory_grants: Record<string, unknown>[];
  dav_spaces: Record<string, unknown>[];
  dav_usage: Record<string, unknown>[];
  dav_resources: Record<string, unknown>[];
  dav_uploads: Record<string, unknown>[];
  dav_locks: Record<string, unknown>[];
  dav_changes: Record<string, unknown>[];
  public_shares: Record<string, unknown>[];
  audit_events: Record<string, unknown>[];
  instance_setup: Record<string, unknown>[];
};

export type MetadataDocument = {
  format: typeof METADATA_FORMAT;
  version: typeof METADATA_VERSION;
  schemaVersion: typeof SCHEMA_VERSION;
  exportedAt: string;
  tables: MetadataTables;
};

const TABLE_NAMES = [
  "users",
  "credentials",
  "directory_grants",
  "dav_spaces",
  "dav_usage",
  "dav_resources",
  "dav_uploads",
  "dav_locks",
  "dav_changes",
  "public_shares",
  "audit_events",
  "instance_setup",
] as const satisfies readonly (keyof MetadataTables)[];

const SELECTS: Record<keyof MetadataTables, string> = {
  users:
    "SELECT id,username,created_at,disabled_at,role,password_hash,auth_version,quota_bytes FROM users ORDER BY id",
  credentials:
    "SELECT id,user_id,label,secret_hash,scope_path,permission,created_at,revoked_at,scope_resource_id,grant_id FROM credentials ORDER BY id",
  directory_grants:
    "SELECT id,user_id,resource_id,permission,created_at,revoked_at FROM directory_grants ORDER BY id",
  dav_spaces: "SELECT user_id,revision FROM dav_spaces ORDER BY user_id",
  dav_usage:
    "SELECT user_id,used_bytes,file_count,quota_start_bytes FROM dav_usage ORDER BY user_id",
  dav_resources:
    "SELECT id,user_id,parent_id,path,kind,object_key,size,content_type,created_at,modified_at,version,properties FROM dav_resources ORDER BY user_id,path,id",
  dav_uploads:
    "SELECT object_key,user_id,created_at,unreferenced_at,retired_at,cleanup_generation FROM dav_uploads WHERE object_key IN (SELECT object_key FROM dav_resources WHERE object_key IS NOT NULL) ORDER BY object_key",
  dav_locks:
    "SELECT token,user_id,credential_id,path,depth,expires_at,owner_xml FROM dav_locks ORDER BY token",
  dav_changes:
    "SELECT sequence,cursor,user_id,resource_id,path,kind,action,version,modified_at,changed_at FROM dav_changes ORDER BY sequence",
  public_shares: "SELECT id,resource_id,created_by,created_at FROM public_shares ORDER BY id",
  audit_events:
    "SELECT id,kind,actor_id,subject_type,subject_id,subject_user_id,created_at FROM audit_events ORDER BY id",
  instance_setup: "SELECT id,initialized_at,initial_admin_id FROM instance_setup ORDER BY id",
};

export async function snapshotMetadata(db: MetadataDatabase): Promise<MetadataDocument> {
  const statements = TABLE_NAMES.map((name) => db.prepare(SELECTS[name]));
  const results = await db.batch<Record<string, unknown>>(statements);
  const tables = {} as MetadataTables;
  TABLE_NAMES.forEach((name, index) => {
    tables[name] = results[index]?.results ?? [];
  });
  return {
    format: METADATA_FORMAT,
    version: METADATA_VERSION,
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    tables,
  };
}

function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = sortedValue(record[key]);
    return out;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortedValue(value));
}

export function manifestDigest(manifest: ArchiveManifest): string {
  return sha256Hex(stableStringify(manifest));
}

export function validObjectKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length < 1 || key.length > 512) return false;
  if (key.includes("\0") || key.includes("\\") || key.startsWith("/") || key.endsWith("/"))
    return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(key)) return false;
  const segments = key.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false;
  if ([".tmp", ".meta", ".stage"].includes(segments[0]!)) return false;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const isString = (value: unknown): value is string => typeof value === "string";
const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isNonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isPosInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isTimestamp = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 64 &&
  !Number.isNaN(Date.parse(value));
const isShortString = (value: unknown, max = 2048): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const normalizeErrorPath = (path: string) => {
  try {
    return normalizePath(path) === path && path.length <= 2048;
  } catch {
    return false;
  }
};

export function validateManifest(value: unknown): {
  manifest?: ArchiveManifest;
  errors: string[];
} {
  const errors: string[] = [];
  if (!isRecord(value)) return { errors: ["Manifest must be a JSON object"] };
  if (value.format !== ARCHIVE_FORMAT) errors.push("Unsupported archive format");
  if (value.version !== ARCHIVE_VERSION) errors.push("Unsupported archive version");
  if (!isShortString(value.archiveId, 128)) errors.push("Invalid archiveId");
  if (!isTimestamp(value.createdAt)) errors.push("Invalid manifest createdAt");
  if (!isRecord(value.generator) || !isNonEmpty(value.generator.name))
    errors.push("Invalid manifest generator");
  if (value.generator !== undefined && isRecord(value.generator)) {
    if (!isString(value.generator.version) || value.generator.version.length > 64)
      errors.push("Invalid manifest generator version");
    if (value.generator.schemaVersion !== SCHEMA_VERSION)
      errors.push("Unsupported manifest schemaVersion");
  }
  if (!isRecord(value.source)) errors.push("Invalid manifest source");
  else if (!(value.source.label === null || isString(value.source.label)))
    errors.push("Invalid manifest source label");
  if (!isRecord(value.metadata)) errors.push("Invalid manifest metadata descriptor");
  else {
    if (value.metadata.file !== "metadata.json") errors.push("Invalid metadata file name");
    if (!isHex64(value.metadata.sha256)) errors.push("Invalid metadata sha256");
    if (!isNonNegInt(value.metadata.bytes)) errors.push("Invalid metadata byte length");
  }
  const stats = value.stats;
  if (!isRecord(stats)) errors.push("Invalid manifest stats");
  else {
    for (const key of [
      "users",
      "resources",
      "files",
      "directories",
      "totalBytes",
      "changes",
      "objectCount",
      "objectBytes",
    ]) {
      if (!isNonNegInt(stats[key])) errors.push(`Invalid manifest stats.${key}`);
    }
  }
  const objects = value.objects;
  let objectBytes = 0;
  if (!Array.isArray(objects)) errors.push("Manifest objects must be an array");
  else {
    const seen = new Set<string>();
    objects.forEach((entry, index) => {
      if (!isRecord(entry)) {
        errors.push(`objects[${index}] must be an object`);
        return;
      }
      if (!validObjectKey(entry.key)) errors.push(`objects[${index}] has an invalid key`);
      else if (seen.has(entry.key)) errors.push(`Duplicate object key: ${entry.key}`);
      else seen.add(entry.key);
      if (!isNonNegInt(entry.size)) errors.push(`objects[${index}] has an invalid size`);
      else objectBytes += entry.size;
      if (!isHex64(entry.sha256)) errors.push(`objects[${index}] has an invalid sha256`);
      if (!(
        entry.contentType === undefined ||
        entry.contentType === null ||
        (isString(entry.contentType) && entry.contentType.length <= 512)
      ))
        errors.push(`objects[${index}] has an invalid contentType`);
    });
    if (isRecord(stats)) {
      if (stats.objectCount !== objects.length)
        errors.push("stats.objectCount does not match objects");
      if (stats.objectBytes !== objectBytes)
        errors.push("stats.objectBytes does not match objects");
    }
  }
  if (
    isRecord(stats) &&
    isNonNegInt(stats.files) &&
    isNonNegInt(stats.directories) &&
    isNonNegInt(stats.resources)
  ) {
    if (stats.files + stats.directories !== stats.resources)
      errors.push("stats.resources must equal files + directories");
  }
  if (errors.length > 0) return { errors };
  // Normalize optional object contentType to an explicit nullable value.
  const manifest = value as unknown as ArchiveManifest;
  manifest.objects = manifest.objects.map((entry) => ({
    ...entry,
    contentType: entry.contentType ?? null,
  }));
  return { manifest, errors: [] };
}

export function computeMetadataSummary(doc: MetadataDocument): ArchiveStats {
  const resources = doc.tables.dav_resources;
  const objects = new Map<string, number>();
  let files = 0;
  let directories = 0;
  let totalBytes = 0;
  for (const row of resources) {
    if (row.kind === "file") {
      files++;
      totalBytes += Number(row.size);
      if (typeof row.object_key === "string") objects.set(row.object_key, Number(row.size));
    } else if (row.kind === "directory") directories++;
  }
  let objectBytes = 0;
  for (const size of objects.values()) objectBytes += size;
  return {
    users: doc.tables.users.length,
    resources: resources.length,
    files,
    directories,
    totalBytes,
    changes: doc.tables.dav_changes.length,
    objectCount: objects.size,
    objectBytes,
  };
}

export function validateMetadataDocument(
  value: unknown,
  manifest: ArchiveManifest,
): { doc?: MetadataDocument; errors: string[] } {
  const errors: string[] = [];
  const fail = (message: string) => {
    if (errors.length < 100) errors.push(message);
  };
  if (!isRecord(value)) return { errors: ["Metadata must be a JSON object"] };
  if (value.format !== METADATA_FORMAT) fail("Unsupported metadata format");
  if (value.version !== METADATA_VERSION) fail("Unsupported metadata version");
  if (value.schemaVersion !== SCHEMA_VERSION) fail("Unsupported metadata schemaVersion");
  if (!isTimestamp(value.exportedAt)) fail("Invalid metadata exportedAt");
  if (!isRecord(value.tables)) return { errors: [...errors, "Metadata tables missing"] };
  const tables = value.tables;
  for (const name of TABLE_NAMES) {
    if (!Array.isArray(tables[name])) fail(`Metadata table ${name} must be an array`);
  }
  if (errors.length > 0) return { errors };

  const typed = value as unknown as MetadataDocument;
  const rows = typed.tables;
  const manifestObjects = new Map<string, ArchiveObject>();
  for (const object of manifest.objects) {
    if (manifestObjects.has(object.key)) fail(`Duplicate manifest object ${object.key}`);
    manifestObjects.set(object.key, object);
  }

  const users = new Map<string, Record<string, unknown>>();
  const usernames = new Set<string>();
  for (const [index, row] of rows.users.entries()) {
    const p = `users[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isShortString(row.id, 128) || users.has(row.id))
      fail(`${p} has an invalid or duplicate id`);
    else users.set(row.id, row);
    if (!validUsername(row.username) || usernames.has(row.username))
      fail(`${p} has an invalid or duplicate username`);
    else usernames.add(row.username);
    if (row.role !== "admin" && row.role !== "user") fail(`${p} has an invalid role`);
    if (
      !isNullableString(row.password_hash) ||
      (row.password_hash && String(row.password_hash).length > 1024)
    )
      fail(`${p} has an invalid password_hash`);
    if (!isNonNegInt(row.auth_version)) fail(`${p} has an invalid auth_version`);
    if (!(row.quota_bytes === null || isNonNegInt(row.quota_bytes)))
      fail(`${p} has an invalid quota_bytes`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
    if (!(row.disabled_at === null || isTimestamp(row.disabled_at)))
      fail(`${p} has an invalid disabled_at`);
  }
  if (![...users.values()].some((user) => user.role === "admin" && user.disabled_at === null))
    fail("Metadata must contain at least one active administrator");

  const resources = new Map<string, Record<string, unknown>>();
  const resourcePaths = new Set<string>();
  const objectSizes = new Map<string, number>();
  let rootCount = 0;
  for (const [index, row] of rows.dav_resources.entries()) {
    const p = `dav_resources[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isShortString(row.id, 128) || resources.has(row.id)) {
      fail(`${p} has an invalid or duplicate id`);
    } else resources.set(row.id, row);
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    if (typeof row.path !== "string" || !normalizeErrorPath(row.path))
      fail(`${p} has an invalid path`);
    else {
      const key = row.user_id + "\0" + row.path;
      if (resourcePaths.has(key)) fail(`${p} duplicates a user path`);
      resourcePaths.add(key);
    }
    if (row.kind !== "file" && row.kind !== "directory") fail(`${p} has an invalid kind`);
    if (!isNonNegInt(row.size)) fail(`${p} has an invalid size`);
    if (!(
      row.content_type === null ||
      (isString(row.content_type) && row.content_type.length <= 512)
    ))
      fail(`${p} has an invalid content_type`);
    if (!isTimestamp(row.created_at) || !isTimestamp(row.modified_at))
      fail(`${p} has an invalid timestamp`);
    if (!isNonEmpty(row.version) || String(row.version).length > 128)
      fail(`${p} has an invalid version`);
    if (typeof row.properties !== "string" || row.properties.length > 65536)
      fail(`${p} has invalid properties`);
    else {
      try {
        if (!Array.isArray(JSON.parse(row.properties)))
          fail(`${p} properties must be a JSON array`);
      } catch {
        fail(`${p} properties are not valid JSON`);
      }
    }
    if (row.kind === "directory") {
      if (row.object_key !== null) fail(`${p} directory cannot reference an object`);
      if (row.size !== 0) fail(`${p} directory size must be zero`);
    } else if (row.kind === "file") {
      if (!validObjectKey(row.object_key)) fail(`${p} has an invalid object_key`);
      else {
        const object = manifestObjects.get(row.object_key);
        if (!object) fail(`${p} references an object missing from the manifest`);
        else if (row.size !== object.size)
          fail(`${p} size does not match object ${row.object_key}`);
        const previous = objectSizes.get(row.object_key);
        if (previous !== undefined && previous !== row.size)
          fail(`${p} shares an object key with a conflicting size`);
        objectSizes.set(row.object_key, Number(row.size));
      }
    }
    if (row.path === "/") {
      rootCount++;
      if (row.kind !== "directory" || row.parent_id !== null) fail(`${p} has an invalid root`);
      if (row.user_id !== undefined && !isString(row.user_id)) fail(`${p} root user invalid`);
    } else {
      if (!isNonEmpty(row.parent_id)) fail(`${p} is missing parent_id`);
      if (row.path === "/" || typeof row.path !== "string") fail(`${p} invalid non-root path`);
    }
  }
  for (const [index, row] of rows.dav_resources.entries()) {
    if (!isRecord(row) || row.path === "/") continue;
    const p = `dav_resources[${index}]`;
    const parent = resources.get(String(row.parent_id));
    if (!parent) fail(`${p} references a missing parent`);
    else {
      if (parent.kind !== "directory") fail(`${p} parent is not a directory`);
      if (parent.user_id !== row.user_id) fail(`${p} parent belongs to another user`);
      const parentPath = String(row.path).slice(0, String(row.path).lastIndexOf("/")) || "/";
      if (parent.path !== parentPath) fail(`${p} parent path does not match`);
    }
  }
  for (const [userId, user] of users) {
    const root = [...resources.values()].find((row) => row.user_id === userId && row.path === "/");
    if (!root) fail(`User ${String(user.id)} is missing a root directory`);
  }
  if (rootCount !== users.size) fail("Each user must have exactly one root directory");

  const expectedObjects = new Set(objectSizes.keys());
  if (expectedObjects.size !== manifestObjects.size)
    fail("Manifest object list must match referenced resource objects");
  for (const key of manifestObjects.keys()) {
    if (!expectedObjects.has(key)) fail(`Manifest contains an unreferenced object: ${key}`);
  }
  const spaces = new Set<string>();
  for (const [index, row] of rows.dav_spaces.entries()) {
    if (!isRecord(row)) {
      fail(`dav_spaces[${index}] must be an object`);
      continue;
    }
    if (!isString(row.user_id) || !users.has(row.user_id) || spaces.has(row.user_id))
      fail(`dav_spaces[${index}] has an invalid or duplicate user_id`);
    else spaces.add(row.user_id);
    if (!isNonNegInt(row.revision)) fail(`dav_spaces[${index}] has an invalid revision`);
  }
  if (spaces.size !== users.size) fail("Each user must have exactly one dav_spaces row");

  const usageByUser = new Map<string, { used: number; files: number }>();
  for (const row of rows.dav_resources) {
    if (row.kind !== "file" || typeof row.user_id !== "string" || typeof row.size !== "number")
      continue;
    const current = usageByUser.get(row.user_id) ?? { used: 0, files: 0 };
    current.used += row.size;
    current.files++;
    usageByUser.set(row.user_id, current);
  }
  const usageRows = new Set<string>();
  for (const [index, row] of rows.dav_usage.entries()) {
    if (!isRecord(row)) {
      fail(`dav_usage[${index}] must be an object`);
      continue;
    }
    if (!isString(row.user_id) || !users.has(row.user_id) || usageRows.has(row.user_id))
      fail(`dav_usage[${index}] has an invalid or duplicate user_id`);
    else usageRows.add(row.user_id);
    const expected = usageByUser.get(String(row.user_id)) ?? { used: 0, files: 0 };
    if (row.used_bytes !== expected.used || row.file_count !== expected.files)
      fail(`dav_usage[${index}] does not match file resources`);
    if (!(row.quota_start_bytes === null || isNonNegInt(row.quota_start_bytes)))
      fail(`dav_usage[${index}] has invalid quota_start_bytes`);
  }
  if (usageRows.size !== users.size) fail("Each user must have exactly one dav_usage row");

  const credentials = new Map<string, Record<string, unknown>>();
  const secretHashes = new Set<string>();
  for (const [index, row] of rows.credentials.entries()) {
    const p = `credentials[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isShortString(row.id, 128) || credentials.has(row.id))
      fail(`${p} has an invalid or duplicate id`);
    else credentials.set(row.id, row);
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    if (!isShortString(row.label, 1024)) fail(`${p} has an invalid label`);
    if (!isHex64(row.secret_hash) || secretHashes.has(row.secret_hash))
      fail(`${p} has an invalid or duplicate secret_hash`);
    else secretHashes.add(row.secret_hash);
    if (typeof row.scope_path !== "string" || !normalizeErrorPath(row.scope_path))
      fail(`${p} has an invalid scope_path`);
    if (!["read", "write", "manage"].includes(String(row.permission)))
      fail(`${p} has an invalid permission`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
    if (!(row.revoked_at === null || isTimestamp(row.revoked_at)))
      fail(`${p} has an invalid revoked_at`);
    if (!(row.scope_resource_id === null || isShortString(row.scope_resource_id, 128)))
      fail(`${p} has an invalid scope_resource_id`);
    if (!(row.grant_id === null || isShortString(row.grant_id, 128)))
      fail(`${p} has an invalid grant_id`);
  }

  const grants = new Map<string, Record<string, unknown>>();
  for (const [index, row] of rows.directory_grants.entries()) {
    const p = `directory_grants[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isShortString(row.id, 128) || grants.has(row.id))
      fail(`${p} has an invalid or duplicate id`);
    else grants.set(row.id, row);
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    if (!isString(row.resource_id)) fail(`${p} has an invalid resource_id`);
    else if (resources.has(row.resource_id)) {
      const target = resources.get(row.resource_id)!;
      if (target.kind !== "directory") fail(`${p} targets a non-directory resource`);
      if (target.user_id === row.user_id) fail(`${p} targets the grantee's own space`);
    }
    if (row.permission !== "read" && row.permission !== "write")
      fail(`${p} has an invalid permission`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
    if (!(row.revoked_at === null || isTimestamp(row.revoked_at)))
      fail(`${p} has an invalid revoked_at`);
  }
  for (const [index, row] of rows.credentials.entries()) {
    if (!isRecord(row)) continue;
    if (row.scope_resource_id !== null && row.scope_resource_id !== undefined) {
      // A credential scoped to a resource ID can outlive the deleted target
      // directory (the view then makes it inactive); preserve the dangling ID.
      if (
        resources.has(String(row.scope_resource_id)) &&
        resources.get(String(row.scope_resource_id))!.kind !== "directory"
      )
        fail(`credentials[${index}] scope resource is not a directory`);
    }
    if (row.grant_id !== null && row.grant_id !== undefined) {
      const grant = grants.get(String(row.grant_id));
      if (!grant) fail(`credentials[${index}] references a missing grant`);
      else if (grant.user_id !== row.user_id)
        fail(`credentials[${index}] grant belongs to another user`);
    }
  }

  const publicIds = new Set<string>();
  const sharedResources = new Set<string>();
  for (const [index, row] of rows.public_shares.entries()) {
    const p = `public_shares[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isShortString(row.id, 128) || publicIds.has(row.id))
      fail(`${p} has an invalid or duplicate id`);
    else publicIds.add(row.id);
    const resource = isString(row.resource_id) ? resources.get(row.resource_id) : undefined;
    if (
      !resource ||
      (resource.kind !== "file" && resource.kind !== "directory") ||
      resource.path === "/"
    )
      fail(`${p} must reference a non-root file or directory resource`);
    if (sharedResources.has(String(row.resource_id))) fail(`${p} duplicates a resource share`);
    sharedResources.add(String(row.resource_id));
    if (!isString(row.created_by) || !users.has(row.created_by))
      fail(`${p} references an unknown user`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
  }

  const lockTokens = new Set<string>();
  for (const [index, row] of rows.dav_locks.entries()) {
    const p = `dav_locks[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (
      !isNonEmpty(row.token) ||
      String(row.token).length > 256 ||
      lockTokens.has(String(row.token))
    )
      fail(`${p} has an invalid or duplicate token`);
    else lockTokens.add(String(row.token));
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    const credential = isString(row.credential_id) ? credentials.get(row.credential_id) : undefined;
    if (!credential) fail(`${p} references a missing credential`);
    else if (credential.user_id !== row.user_id) fail(`${p} credential belongs to another user`);
    if (typeof row.path !== "string" || !normalizeErrorPath(row.path))
      fail(`${p} has an invalid path`);
    if (row.depth !== "0" && row.depth !== "infinity") fail(`${p} has an invalid depth`);
    if (!isPosInt(row.expires_at)) fail(`${p} has an invalid expires_at`);
    if (!(row.owner_xml === null || (isString(row.owner_xml) && row.owner_xml.length <= 65536)))
      fail(`${p} has invalid owner_xml`);
  }

  const uploadKeys = new Set<string>();
  for (const [index, row] of rows.dav_uploads.entries()) {
    const p = `dav_uploads[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!validObjectKey(row.object_key) || uploadKeys.has(row.object_key))
      fail(`${p} has an invalid or duplicate object_key`);
    else uploadKeys.add(row.object_key);
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    if (!manifestObjects.has(String(row.object_key)))
      fail(`${p} references an object missing from the manifest`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
    if (!(row.unreferenced_at === null || isTimestamp(row.unreferenced_at)))
      fail(`${p} has an invalid unreferenced_at`);
    if (!(row.retired_at === null || isTimestamp(row.retired_at)))
      fail(`${p} has an invalid retired_at`);
    if (!isNonNegInt(row.cleanup_generation)) fail(`${p} has an invalid cleanup_generation`);
  }

  const sequenceSet = new Set<number>();
  const cursorSet = new Set<string>();
  for (const [index, row] of rows.dav_changes.entries()) {
    const p = `dav_changes[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isPosInt(row.sequence) || sequenceSet.has(row.sequence))
      fail(`${p} has an invalid sequence`);
    else sequenceSet.add(row.sequence);
    if (!isString(row.cursor) || !/^[a-f0-9]{32}$/.test(row.cursor) || cursorSet.has(row.cursor))
      fail(`${p} has an invalid or duplicate cursor`);
    else cursorSet.add(row.cursor);
    if (!isString(row.user_id) || !users.has(row.user_id)) fail(`${p} references an unknown user`);
    if (!isNonEmpty(row.resource_id) || String(row.resource_id).length > 128)
      fail(`${p} has an invalid resource_id`);
    if (typeof row.path !== "string" || !normalizeErrorPath(row.path))
      fail(`${p} has an invalid path`);
    if (row.kind !== "file" && row.kind !== "directory") fail(`${p} has an invalid kind`);
    if (!["create", "update", "delete", "move-from", "move-to"].includes(String(row.action)))
      fail(`${p} has an invalid action`);
    if (!isNonEmpty(row.version) || String(row.version).length > 128)
      fail(`${p} has an invalid version`);
    if (!isTimestamp(row.modified_at) || !isTimestamp(row.changed_at))
      fail(`${p} has an invalid timestamp`);
  }

  for (const [index, row] of rows.instance_setup.entries()) {
    const p = `instance_setup[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (row.id !== 1) fail(`${p} id must be 1`);
    if (!isTimestamp(row.initialized_at)) fail(`${p} has an invalid initialized_at`);
    if (!isString(row.initial_admin_id) || !users.has(row.initial_admin_id))
      fail(`${p} references an unknown initial administrator`);
  }
  if (rows.instance_setup.length !== 1)
    fail("Metadata must contain exactly one instance_setup row");

  const auditIds = new Set<number>();
  for (const [index, row] of rows.audit_events.entries()) {
    const p = `audit_events[${index}]`;
    if (!isRecord(row)) {
      fail(`${p} must be an object`);
      continue;
    }
    if (!isPosInt(row.id) || auditIds.has(row.id)) fail(`${p} has an invalid or duplicate id`);
    else auditIds.add(row.id);
    if (!isShortString(row.kind, 128)) fail(`${p} has an invalid kind`);
    if (!isShortString(row.subject_type, 64)) fail(`${p} has an invalid subject_type`);
    if (!(row.actor_id === null || isString(row.actor_id))) fail(`${p} has an invalid actor_id`);
    if (!(row.subject_id === null || isString(row.subject_id)))
      fail(`${p} has an invalid subject_id`);
    if (!(row.subject_user_id === null || isString(row.subject_user_id)))
      fail(`${p} has an invalid subject_user_id`);
    if (!isTimestamp(row.created_at)) fail(`${p} has an invalid created_at`);
  }

  if (errors.length === 0) {
    const summary = computeMetadataSummary(typed);
    for (const key of [
      "users",
      "resources",
      "files",
      "directories",
      "totalBytes",
      "changes",
      "objectCount",
      "objectBytes",
    ] as const) {
      if (summary[key] !== manifest.stats[key])
        fail(`Metadata ${key} (${summary[key]}) does not match manifest (${manifest.stats[key]})`);
    }
  }
  return errors.length === 0 ? { doc: typed, errors: [] } : { errors };
}

function insertStatements(
  db: MetadataDatabase,
  table: string,
  columns: string[],
  rows: Record<string, unknown>[],
): DatabaseStatement[] {
  if (rows.length === 0) return [];
  const statements: DatabaseStatement[] = [];
  const chunkRows = Math.max(1, Math.floor(100 / columns.length));
  const columnSql = columns.join(",");
  const rowSql = "(" + columns.map(() => "?").join(",") + ")";
  for (let offset = 0; offset < rows.length; offset += chunkRows) {
    const chunk = rows.slice(offset, offset + chunkRows);
    const values = chunk.flatMap((row) => columns.map((column) => row[column] ?? null));
    statements.push(
      db
        .prepare(`INSERT INTO ${table}(${columnSql}) VALUES ${chunk.map(() => rowSql).join(",")}`)
        .bind(...values),
    );
  }
  return statements;
}

export function applyMetadataStatements(
  db: MetadataDatabase,
  doc: MetadataDocument,
): DatabaseStatement[] {
  const rows = doc.tables;
  const statements: DatabaseStatement[] = [];
  for (const table of [
    "public_shares",
    "dav_locks",
    "directory_grants",
    "credentials",
    "dav_resources",
    "dav_uploads",
    "dav_changes",
    "dav_usage",
    "dav_spaces",
    "web_sessions",
    "auth_attempts",
    "instance_setup",
    "dav_commits",
    "users",
    "audit_events",
  ]) {
    statements.push(db.prepare(`DELETE FROM ${table}`));
  }

  // Insert users with no quota first: quota triggers must not run while roots
  // and files from the snapshot are not present yet.
  statements.push(
    ...insertStatements(
      db,
      "users",
      [
        "id",
        "username",
        "created_at",
        "disabled_at",
        "role",
        "password_hash",
        "auth_version",
        "quota_bytes",
      ],
      rows.users.map((user) => ({ ...user, quota_bytes: null })),
    ),
  );
  // Remove rows created by user initialization triggers before inserting the
  // exact snapshot rows. Changes created by triggers are cleared after restores.
  statements.push(
    db.prepare("DELETE FROM dav_resources"),
    db.prepare("DELETE FROM dav_changes"),
    db.prepare("DELETE FROM dav_spaces"),
    db.prepare("DELETE FROM dav_usage"),
  );
  statements.push(
    ...insertStatements(db, "dav_spaces", ["user_id", "revision"], rows.dav_spaces),
    ...insertStatements(
      db,
      "dav_usage",
      ["user_id", "used_bytes", "file_count", "quota_start_bytes"],
      rows.users.map((user) => ({
        user_id: user.id,
        used_bytes: 0,
        file_count: 0,
        quota_start_bytes: null,
      })),
    ),
  );
  const orderedResources = [...rows.dav_resources].sort((a, b) => {
    const left = String(a.path);
    const right = String(b.path);
    return (
      left.length - right.length ||
      left.localeCompare(right) ||
      String(a.id).localeCompare(String(b.id))
    );
  });
  statements.push(
    ...insertStatements(
      db,
      "dav_resources",
      [
        "id",
        "user_id",
        "parent_id",
        "path",
        "kind",
        "object_key",
        "size",
        "content_type",
        "created_at",
        "modified_at",
        "version",
        "properties",
      ],
      orderedResources,
    ),
    db.prepare("DELETE FROM dav_changes"),
  );
  const orderedChanges = [...rows.dav_changes].sort(
    (a, b) => Number(a.sequence) - Number(b.sequence),
  );
  statements.push(
    ...insertStatements(
      db,
      "dav_changes",
      [
        "sequence",
        "cursor",
        "user_id",
        "resource_id",
        "path",
        "kind",
        "action",
        "version",
        "modified_at",
        "changed_at",
      ],
      orderedChanges,
    ),
  );
  const usageTable = rows.dav_usage;
  for (const usage of usageTable) {
    statements.push(
      db
        .prepare(
          "UPDATE dav_usage SET used_bytes=?,file_count=?,quota_start_bytes=NULL WHERE user_id=?",
        )
        .bind(usage.used_bytes, usage.file_count, usage.user_id),
    );
  }
  for (const user of rows.users) {
    if (user.quota_bytes !== null && user.quota_bytes !== undefined) {
      statements.push(
        db.prepare("UPDATE users SET quota_bytes=? WHERE id=?").bind(user.quota_bytes, user.id),
      );
    }
  }
  statements.push(
    ...insertStatements(
      db,
      "directory_grants",
      ["id", "user_id", "resource_id", "permission", "created_at", "revoked_at"],
      rows.directory_grants,
    ),
    ...insertStatements(
      db,
      "credentials",
      [
        "id",
        "user_id",
        "label",
        "secret_hash",
        "scope_path",
        "permission",
        "created_at",
        "revoked_at",
        "scope_resource_id",
        "grant_id",
      ],
      rows.credentials,
    ),
    ...insertStatements(
      db,
      "public_shares",
      ["id", "resource_id", "created_by", "created_at"],
      rows.public_shares,
    ),
    ...insertStatements(
      db,
      "dav_locks",
      ["token", "user_id", "credential_id", "path", "depth", "expires_at", "owner_xml"],
      rows.dav_locks,
    ),
    ...insertStatements(
      db,
      "dav_uploads",
      [
        "object_key",
        "user_id",
        "created_at",
        "unreferenced_at",
        "retired_at",
        "cleanup_generation",
      ],
      rows.dav_uploads,
    ),
    ...insertStatements(
      db,
      "instance_setup",
      ["id", "initialized_at", "initial_admin_id"],
      rows.instance_setup,
    ),
    db.prepare("DELETE FROM audit_events"),
    ...insertStatements(
      db,
      "audit_events",
      ["id", "kind", "actor_id", "subject_type", "subject_id", "subject_user_id", "created_at"],
      rows.audit_events,
    ),
  );
  const summary = computeMetadataSummary(doc);
  statements.push(
    db
      .prepare(
        "INSERT INTO import_verifications(id,users,resources,files,total_bytes,changes) VALUES(1,?,?,?,?,?)",
      )
      .bind(summary.users, summary.resources, summary.files, summary.totalBytes, summary.changes),
    db.prepare("DELETE FROM import_verifications WHERE id=1"),
  );
  return statements;
}
