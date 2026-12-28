import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  computeMetadataSummary,
  manifestDigest,
  METADATA_FORMAT,
  SCHEMA_VERSION,
  validObjectKey,
  validateManifest,
  validateMetadataDocument,
  type ArchiveManifest,
  type ArchiveObject,
  type MetadataDocument,
} from "../../src/migration/format.ts";

const BLOCK = 512;
const MAX_OCTAL = 0o77777777777;

export class MigrationError extends Error {
  readonly code?: string;
  readonly sessionId?: string;
  constructor(message: string, options: { code?: string; sessionId?: string } = {}) {
    super(message);
    this.name = "MigrationError";
    this.code = options.code;
    this.sessionId = options.sessionId;
  }
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function tarHeader(name: string, size: number): Buffer {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_OCTAL)
    throw new MigrationError(`Entry is too large for the archive format: ${name}`);
  let prefix = "";
  let leaf = name;
  if (Buffer.byteLength(name, "utf8") > 100) {
    const slash = name.lastIndexOf("/");
    while (slash > 0) {
      const candidatePrefix = name.slice(0, slash);
      const candidateLeaf = name.slice(slash + 1);
      if (
        Buffer.byteLength(candidatePrefix, "utf8") <= 155 &&
        Buffer.byteLength(candidateLeaf, "utf8") <= 100
      ) {
        prefix = candidatePrefix;
        leaf = candidateLeaf;
        break;
      }
    }
    if (Buffer.byteLength(leaf, "utf8") > 100 || Buffer.byteLength(prefix, "utf8") > 155)
      throw new MigrationError(`Archive entry name is too long: ${name}`);
  }
  const header = Buffer.alloc(BLOCK);
  header.write(leaf, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(checksumText, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) throw new MigrationError("Short write while creating archive");
    offset += bytesWritten;
  }
}

async function writeTarEntryFromFile(
  handle: FileHandle,
  name: string,
  sourcePath: string,
  size: number,
): Promise<void> {
  await writeAll(handle, tarHeader(name, size));
  if (size === 0) return;
  const source = await open(sourcePath, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let position = 0;
    while (position < size) {
      const toRead = Math.min(buffer.byteLength, size - position);
      const { bytesRead } = await source.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) throw new MigrationError(`Source file changed while archiving: ${name}`);
      await writeAll(handle, buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await source.close();
  }
  const remainder = size % BLOCK;
  if (remainder) await writeAll(handle, Buffer.alloc(BLOCK - remainder));
}

async function writeTarEntryFromBuffer(
  handle: FileHandle,
  name: string,
  data: Buffer,
): Promise<void> {
  await writeAll(handle, tarHeader(name, data.byteLength));
  if (data.byteLength > 0) await writeAll(handle, data);
  const remainder = data.byteLength % BLOCK;
  if (remainder) await writeAll(handle, Buffer.alloc(BLOCK - remainder));
}

export type TarEntry = { name: string; offset: number; size: number };

function parseOctal(buffer: Buffer): number {
  const text = buffer.toString("ascii").replace(/\0.*$/, "").trim();
  if (!text || !/^[0-7]+$/.test(text)) throw new MigrationError("Invalid tar header number");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new MigrationError("Invalid tar header size");
  return value;
}

async function indexTar(path: string): Promise<Map<string, TarEntry>> {
  const info = await stat(path);
  const fh = await open(path, "r");
  const entries = new Map<string, TarEntry>();
  try {
    const header = Buffer.alloc(BLOCK);
    let offset = 0;
    let sawEnd = false;
    while (offset + BLOCK <= info.size) {
      const { bytesRead } = await fh.read(header, 0, BLOCK, offset);
      if (bytesRead !== BLOCK) throw new MigrationError("Truncated tar archive");
      if (header.every((byte) => byte === 0)) {
        sawEnd = true;
        break;
      }
      const storedChecksum = parseOctal(header.subarray(148, 154));
      let computed = 0;
      for (let index = 0; index < BLOCK; index++) {
        computed += index >= 148 && index < 156 ? 0x20 : header[index]!;
      }
      if (computed !== storedChecksum) throw new MigrationError("Tar header checksum mismatch");
      const type = header[156];
      if (type !== 0x30 && type !== 0x00)
        throw new MigrationError("Unsupported archive entry type");
      let name = header.toString("utf8", 0, 100).replace(/\0.*$/s, "");
      const prefix = header.toString("utf8", 345, 500).replace(/\0.*$/s, "");
      if (prefix) name = prefix + "/" + name;
      const size = parseOctal(header.subarray(124, 136));
      const dataOffset = offset + BLOCK;
      if (dataOffset + size > info.size) throw new MigrationError("Truncated tar entry data");
      if (entries.has(name)) throw new MigrationError(`Duplicate archive entry: ${name}`);
      entries.set(name, { name, offset: dataOffset, size });
      offset = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
    }
    if (!sawEnd) throw new MigrationError("Archive is missing the end marker");
  } finally {
    await fh.close();
  }
  return entries;
}

async function readEntry(path: string, entry: TarEntry): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buffer = Buffer.alloc(entry.size);
    let offset = 0;
    while (offset < entry.size) {
      const { bytesRead } = await fh.read(
        buffer,
        offset,
        entry.size - offset,
        entry.offset + offset,
      );
      if (bytesRead <= 0) throw new MigrationError("Truncated archive entry");
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await fh.close();
  }
}

async function hashEntry(path: string, entry: TarEntry): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  if (entry.size === 0) return { sha256: hash.digest("hex"), size: 0 };
  let size = 0;
  const stream = createReadStream(path, {
    start: entry.offset,
    end: entry.offset + entry.size - 1,
  });
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.byteLength;
      hash.update(buffer);
    }
  } finally {
    stream.destroy();
  }
  return { sha256: hash.digest("hex"), size };
}

export type ArchiveBundle = {
  path: string;
  manifest: ArchiveManifest;
  manifestSha256: string;
  metadataBytes: Buffer;
  metadata: MetadataDocument;
  entries: Map<string, TarEntry>;
};

export async function inspectArchive(path: string): Promise<ArchiveBundle> {
  const entries = await indexTar(path);
  const manifestEntry = entries.get("manifest.json");
  const metadataEntry = entries.get("metadata.json");
  if (!manifestEntry || !metadataEntry)
    throw new MigrationError("Archive is missing manifest.json or metadata.json");
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse((await readEntry(path, manifestEntry)).toString("utf8"));
  } catch {
    throw new MigrationError("Archive manifest is not valid JSON");
  }
  const validatedManifest = validateManifest(manifestValue);
  if (!validatedManifest.manifest)
    throw new MigrationError("Invalid archive manifest: " + validatedManifest.errors.join("; "), {
      code: "manifest_invalid",
    });
  const manifest = validatedManifest.manifest;
  const metadataBytes = await readEntry(path, metadataEntry);
  if (metadataBytes.byteLength !== manifest.metadata.bytes)
    throw new MigrationError("Metadata byte length does not match manifest", {
      code: "metadata_checksum_mismatch",
    });
  if (createHash("sha256").update(metadataBytes).digest("hex") !== manifest.metadata.sha256)
    throw new MigrationError("Metadata checksum does not match manifest", {
      code: "metadata_checksum_mismatch",
    });
  let metadataValue: unknown;
  try {
    metadataValue = JSON.parse(metadataBytes.toString("utf8"));
  } catch {
    throw new MigrationError("Metadata is not valid JSON");
  }
  const validatedMetadata = validateMetadataDocument(metadataValue, manifest);
  if (!validatedMetadata.doc)
    throw new MigrationError(
      "Metadata preflight failed: " + validatedMetadata.errors.slice(0, 5).join("; "),
      { code: "metadata_invalid" },
    );
  const expectedEntries = new Set(["manifest.json", "metadata.json"]);
  for (const object of manifest.objects) {
    const name = "objects/" + object.key;
    expectedEntries.add(name);
    const entry = entries.get(name);
    if (!entry)
      throw new MigrationError(`Archive is missing object ${object.key}`, {
        code: "object_missing",
      });
    if (entry.size !== object.size)
      throw new MigrationError(`Archive object ${object.key} has an unexpected size`, {
        code: "size_mismatch",
      });
    const hashed = await hashEntry(path, entry);
    if (hashed.size !== object.size || hashed.sha256 !== object.sha256)
      throw new MigrationError(`Archive object ${object.key} checksum mismatch`, {
        code: "checksum_mismatch",
      });
  }
  for (const name of entries.keys()) {
    if (!expectedEntries.has(name))
      throw new MigrationError(`Unexpected archive entry: ${name}`, { code: "unexpected_entry" });
  }
  return {
    path,
    manifest,
    manifestSha256: manifestDigest(manifest),
    metadataBytes,
    metadata: validatedMetadata.doc,
    entries,
  };
}

export type JsonResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  text: string;
};

export class DavoraClient {
  readonly origin: string;
  readonly insecure: boolean;
  cookie: string | null = null;
  readonly username: string;
  password: string;
  extraHeaders: Record<string, string>;

  constructor(
    baseUrl: string,
    username: string,
    password: string,
    insecure = false,
    extraHeaders: Record<string, string> = {},
  ) {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      throw new MigrationError(`Invalid target URL: ${baseUrl}`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new MigrationError("Target URL must use https:// (or http:// only for local proxies)");
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
      throw new MigrationError("Target URL must be an origin without path, query or credentials");
    this.origin = url.origin;
    this.insecure = insecure;
    this.username = username;
    this.password = password;
    this.extraHeaders = extraHeaders;
  }

  private transport() {
    return this.origin.startsWith("https:") ? https : http;
  }

  private baseHeaders(
    extra: Record<string, string | number> = {},
  ): Record<string, string | number> {
    return {
      ...this.extraHeaders,
      Origin: this.origin,
      "User-Agent": "davora-migrate/1",
      ...(this.cookie ? { Cookie: this.cookie } : {}),
      ...extra,
    };
  }

  requestStream(
    method: string,
    path: string,
    options: {
      headers?: Record<string, string | number>;
      body?: Buffer | NodeJS.ReadableStream;
    } = {},
  ): Promise<http.IncomingMessage> {
    const url = new URL(path, this.origin);
    const transport = this.transport();
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method,
          ...(url.protocol === "https:" ? { rejectUnauthorized: !this.insecure } : {}),
          headers: this.baseHeaders(options.headers),
        },
        (res) => resolve(res),
      );
      req.on("error", (error) => reject(error));
      if (options.body !== undefined) {
        if (Buffer.isBuffer(options.body)) req.end(options.body);
        else {
          options.body.on("error", (error) => req.destroy(error));
          options.body.pipe(req);
        }
      } else req.end();
    });
  }

  async readJsonResponse(res: http.IncomingMessage): Promise<JsonResponse> {
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    let body: unknown = null;
    if (text && (res.headers["content-type"] ?? "").includes("application/json")) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: res.statusCode ?? 0, headers: res.headers, body, text };
  }

  async login(): Promise<void> {
    const response = await this.json("POST", "/api/v1/auth/login", {
      body: { username: this.username, password: this.password },
      allowStatus: [200],
    });
    const cookies = response.headers["set-cookie"];
    const list = Array.isArray(cookies) ? cookies : cookies ? [cookies] : [];
    const session = list.find((value) => value.startsWith("__Host-davora_session="));
    if (!session) throw new MigrationError("Login did not return a session cookie");
    this.cookie = session.split(";")[0]!;
  }

  async json(
    method: string,
    path: string,
    options: {
      body?: unknown;
      raw?: Buffer;
      headers?: Record<string, string | number>;
      allowStatus?: number[];
    } = {},
  ): Promise<JsonResponse> {
    const headers: Record<string, string | number> = options.headers ? { ...options.headers } : {};
    let payload: Buffer | undefined;
    if (options.raw !== undefined) {
      payload = options.raw;
      headers["Content-Type"] ??= "application/json";
    } else if (options.body !== undefined) {
      payload = Buffer.from(JSON.stringify(options.body));
      headers["Content-Type"] ??= "application/json";
    }
    if (payload) headers["Content-Length"] = payload.byteLength;
    const res = await this.requestStream(method, path, { headers, body: payload });
    const response = await this.readJsonResponse(res);
    if (options.allowStatus && !options.allowStatus.includes(response.status))
      throw this.responseError(method, path, response);
    if (!options.allowStatus && (response.status < 200 || response.status >= 300))
      throw this.responseError(method, path, response);
    return response;
  }

  responseError(method: string, path: string, response: JsonResponse): MigrationError {
    const body = response.body as Record<string, unknown> | null;
    const code = typeof body?.code === "string" ? body.code : undefined;
    const message =
      typeof body?.error === "string"
        ? body.error
        : response.text.slice(0, 300) || "Request failed";
    const details = Array.isArray(body?.details)
      ? ": " + (body.details as unknown[]).slice(0, 5).join("; ")
      : "";
    const missing = Array.isArray(body?.missing)
      ? ` (missing ${String(body.missingCount ?? body.missing.length)} objects)`
      : "";
    return new MigrationError(
      `${method} ${path} failed with HTTP ${response.status}${code ? ` [${code}]` : ""}: ${message}${details}${missing}`,
      { code },
    );
  }

  async downloadObject(
    key: string,
    destination: string,
  ): Promise<{ size: number; sha256: string }> {
    const res = await this.requestStream(
      "GET",
      "/api/v1/admin/migration/export/object?key=" + encodeURIComponent(key),
    );
    if (res.statusCode !== 200) {
      const response = await this.readJsonResponse(res);
      throw this.responseError("GET", "/api/v1/admin/migration/export/object", response);
    }
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.byteLength;
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(res, meter, createWriteStream(destination));
    return { size, sha256: hash.digest("hex") };
  }

  async uploadObjectFromArchive(
    sessionId: string,
    object: ArchiveObject,
    archivePath: string,
    entryOffset: number,
  ): Promise<JsonResponse> {
    const source =
      object.size === 0
        ? undefined
        : createReadStream(archivePath, {
            start: entryOffset,
            end: entryOffset + object.size - 1,
          });
    const res = await this.requestStream(
      "PUT",
      `/api/v1/admin/migration/import/sessions/${encodeURIComponent(sessionId)}/objects?key=${encodeURIComponent(object.key)}`,
      {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": object.size,
        },
        body: source,
      },
    );
    return this.readJsonResponse(res);
  }
}

export async function exportArchive(
  client: DavoraClient,
  outputPath: string,
  options: { sourceLabel?: string | null; quiet?: boolean; log?: (line: string) => void } = {},
): Promise<{ manifest: ArchiveManifest; path: string }> {
  const log = options.log ?? (() => {});
  const freeze = await client.json("POST", "/api/v1/admin/migration/freeze", {
    body: { kind: "export" },
    allowStatus: [201, 409],
  });
  if (freeze.status !== 201)
    throw client.responseError("POST", "/api/v1/admin/migration/freeze", freeze);
  let result: { manifest: ArchiveManifest; path: string } | undefined;
  let failure: unknown;
  try {
    result = await writeExportArchive(client, outputPath, options.sourceLabel ?? null, log);
  } catch (error) {
    failure = error;
  }
  try {
    await client.json("POST", "/api/v1/admin/migration/unfreeze", {
      body: {},
      allowStatus: [200],
    });
  } catch (error) {
    if (failure === undefined) failure = error;
    else console.error(`Warning: could not clear export freeze: ${String(error)}`);
  }
  if (failure !== undefined) throw failure;
  return result!;
}

async function writeExportArchive(
  client: DavoraClient,
  outputPath: string,
  sourceLabel: string | null,
  log: (line: string) => void,
): Promise<{ manifest: ArchiveManifest; path: string }> {
  const tempDir = await mkdtemp(join(tmpdir(), "davora-export-"));
  const partialPath = `${outputPath}.partial-${randomUUID().slice(0, 8)}`;
  let completed = false;
  try {
    const snapshotRaw = await client.json("GET", "/api/v1/admin/migration/export/snapshot", {
      allowStatus: [200],
    });
    // Use the exact snapshot bytes returned by the server for checksums.
    const rawMetadata = Buffer.from(snapshotRaw.text, "utf8");
    let metadataDoc: unknown;
    try {
      metadataDoc = JSON.parse(rawMetadata.toString("utf8"));
    } catch {
      throw new MigrationError("Export snapshot is not valid JSON");
    }
    const doc = metadataDoc as MetadataDocument;
    if (!doc || doc.format !== METADATA_FORMAT || !doc.tables)
      throw new MigrationError("Export snapshot has an unexpected format");
    const summary = computeMetadataSummary(doc);
    const objectMap = new Map<string, { size: number; contentType: string | null }>();
    for (const row of doc.tables.dav_resources) {
      if (row.kind !== "file") continue;
      const key = row.object_key;
      if (!validObjectKey(key)) throw new MigrationError("Snapshot contains an invalid object key");
      if (typeof row.size !== "number" || !Number.isSafeInteger(row.size) || row.size < 0)
        throw new MigrationError("Snapshot contains an invalid file size");
      const existing = objectMap.get(key);
      if (existing && existing.size !== row.size)
        throw new MigrationError("Snapshot shares an object key with conflicting sizes");
      objectMap.set(key, {
        size: row.size,
        contentType: typeof row.content_type === "string" ? row.content_type : null,
      });
    }
    const keys = [...objectMap.keys()].sort();
    log(
      `Exporting ${keys.length} object(s), ${summary.files} file(s), ${summary.totalBytes} byte(s)`,
    );
    const objects: ArchiveObject[] = [];
    for (const [index, key] of keys.entries()) {
      const expected = objectMap.get(key)!;
      const tempPath = join(tempDir, `object-${index}`);
      const downloaded = await client.downloadObject(key, tempPath);
      if (downloaded.size !== expected.size)
        throw new MigrationError(`Object ${key} size changed during export`, {
          code: "size_mismatch",
        });
      objects.push({
        key,
        size: downloaded.size,
        sha256: downloaded.sha256,
        contentType: expected.contentType,
      });
    }
    const metadataSha = createHash("sha256").update(rawMetadata).digest("hex");
    const manifest: ArchiveManifest = {
      format: ARCHIVE_FORMAT,
      version: ARCHIVE_VERSION,
      archiveId: randomUUID(),
      createdAt: new Date().toISOString(),
      generator: { name: "davora-migrate", version: "1", schemaVersion: SCHEMA_VERSION },
      source: { label: sourceLabel },
      metadata: { file: "metadata.json", sha256: metadataSha, bytes: rawMetadata.byteLength },
      stats: {
        ...summary,
        objectCount: objects.length,
        objectBytes: objects.reduce((total, object) => total + object.size, 0),
      },
      objects,
    };
    const validated = validateMetadataDocument(doc, manifest);
    if (!validated.doc)
      throw new MigrationError(
        "Source metadata failed migration preflight: " + validated.errors.slice(0, 5).join("; "),
        { code: "metadata_invalid" },
      );
    await mkdir(dirname(outputPath), { recursive: true });
    const handle = await open(partialPath, "wx", 0o600);
    try {
      await writeTarEntryFromBuffer(
        handle,
        "manifest.json",
        Buffer.from(JSON.stringify(manifest, null, 2)),
      );
      await writeTarEntryFromBuffer(handle, "metadata.json", rawMetadata);
      for (const [index, object] of objects.entries()) {
        const tempPath = join(tempDir, `object-${index}`);
        await writeTarEntryFromFile(handle, "objects/" + object.key, tempPath, object.size);
      }
      await writeAll(handle, Buffer.alloc(BLOCK * 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partialPath, outputPath);
    completed = true;
    return { manifest, path: outputPath };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (!completed) await unlink(partialPath).catch(() => {});
  }
}

function defaultBackupPath(inputPath: string): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  const base = inputPath.replace(/\.tar$/, "").replace(/\.davora$/, "");
  return `${base}.target-backup-${stamp}.davora.tar`;
}

type SessionSummary = {
  id: string;
  manifestSha256: string;
  status: string;
  metadataVerified: boolean;
  objectCount: number;
  uploadedCount: number;
  uploadedKeys?: string[];
};

export async function importArchive(
  client: DavoraClient,
  inputPath: string,
  options: {
    backupPath?: string;
    skipTargetBackup?: boolean;
    log?: (line: string) => void;
  } = {},
): Promise<{
  sessionId: string;
  manifest: ArchiveManifest;
  committed: boolean;
  backupPath: string | null;
}> {
  const log = options.log ?? (() => {});
  const archive = await inspectArchive(inputPath);
  log(
    `Archive verified: ${archive.manifest.stats.users} user(s), ${archive.manifest.stats.files} file(s), ${archive.manifest.stats.totalBytes} byte(s), ${archive.manifest.objects.length} object(s)`,
  );
  const statusResponse = await client.json("GET", "/api/v1/admin/migration/status", {
    allowStatus: [200],
  });
  const status = statusResponse.body as {
    frozen: boolean;
    freeze: { kind: string; referenceId: string | null } | null;
    importSession: SessionSummary | null;
  };
  let session: SessionSummary | null = null;
  let backupPath: string | null = null;
  if (status.frozen && status.freeze) {
    if (
      status.freeze.kind === "import" &&
      status.importSession &&
      status.importSession.manifestSha256 === archive.manifestSha256
    ) {
      const detail = await client.json(
        "GET",
        `/api/v1/admin/migration/import/sessions/${encodeURIComponent(status.importSession.id)}`,
        { allowStatus: [200] },
      );
      session = (detail.body as { session: SessionSummary }).session;
      log(
        `Resuming interrupted import session ${session.id} (${session.uploadedCount} objects already uploaded)`,
      );
    } else if (status.freeze.kind === "import") {
      throw new MigrationError(
        `Target already has a different active import session (${status.freeze.referenceId ?? "unknown"}); cancel it before importing this archive`,
        { code: "import_in_progress", sessionId: status.freeze.referenceId ?? undefined },
      );
    } else {
      throw new MigrationError("Target is frozen for an export; unfreeze it before importing", {
        code: "frozen_by_export",
      });
    }
  } else {
    if (!options.skipTargetBackup) {
      backupPath = options.backupPath ?? defaultBackupPath(inputPath);
      log(`Backing up target instance to ${backupPath}`);
      await exportArchive(client, backupPath, {
        sourceLabel: "target-backup",
        quiet: true,
        log: () => {},
      });
    }
    const created = await client.json("POST", "/api/v1/admin/migration/import/sessions", {
      body: { manifest: archive.manifest },
      allowStatus: [201, 409],
    });
    if (created.status === 201) {
      session = (created.body as { session: SessionSummary }).session;
    } else {
      const body = created.body as Record<string, unknown> | null;
      if (body?.code === "import_in_progress" && typeof body.sessionId === "string") {
        const detail = await client.json(
          "GET",
          `/api/v1/admin/migration/import/sessions/${encodeURIComponent(body.sessionId)}`,
          { allowStatus: [200] },
        );
        session = (detail.body as { session: SessionSummary }).session;
        if (session.manifestSha256 !== archive.manifestSha256)
          throw new MigrationError(
            "Target already has a different active import session; cancel it before importing this archive",
            { code: "import_in_progress", sessionId: session.id },
          );
        log(`Resuming interrupted import session ${session.id}`);
      } else {
        throw client.responseError("POST", "/api/v1/admin/migration/import/sessions", created);
      }
    }
  }
  if (!session)
    throw new MigrationError("Import session could not be created", { code: "session_missing" });
  const sessionId = session.id;
  try {
    const uploaded = new Set(session.uploadedKeys ?? []);
    if (!session.metadataVerified) {
      log("Uploading metadata for target preflight");
      const metadataResponse = await client.json(
        "PUT",
        `/api/v1/admin/migration/import/sessions/${encodeURIComponent(sessionId)}/metadata`,
        { raw: archive.metadataBytes, allowStatus: [200] },
      );
      void metadataResponse;
      session.metadataVerified = true;
    }
    let completedCount = uploaded.size;
    for (const object of archive.manifest.objects) {
      if (uploaded.has(object.key)) continue;
      const entry = archive.entries.get("objects/" + object.key);
      if (!entry) throw new MigrationError(`Missing archive entry for ${object.key}`);
      let lastError: unknown;
      let response: JsonResponse | null = null;
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          response = await client.uploadObjectFromArchive(
            sessionId,
            object,
            archive.path,
            entry.offset,
          );
          if (response.status === 200) break;
          if ([400, 404, 413, 422].includes(response.status)) {
            throw client.responseError(
              "PUT",
              `/api/v1/admin/migration/import/sessions/${sessionId}/objects`,
              response,
            );
          }
          lastError = client.responseError(
            "PUT",
            `/api/v1/admin/migration/import/sessions/${sessionId}/objects`,
            response,
          );
        } catch (error) {
          if (error instanceof MigrationError && error.code) throw error;
          lastError = error;
        }
        if (attempt < 4) await delay(attempt * 400);
      }
      if (!response || response.status !== 200)
        throw new MigrationError(
          `Uploading object ${object.key} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
          { code: "upload_interrupted", sessionId },
        );
      uploaded.add(object.key);
      completedCount++;
      if (completedCount === archive.manifest.objects.length || completedCount % 10 === 0)
        log(`Uploaded ${completedCount}/${archive.manifest.objects.length} object(s)`);
    }
    log("Verifying stored objects and committing metadata");
    const finalize = await client.json(
      "POST",
      `/api/v1/admin/migration/import/sessions/${encodeURIComponent(sessionId)}/finalize`,
      { body: {}, allowStatus: [200] },
    );
    const result = finalize.body as {
      committed?: boolean;
      metadataSha256?: string;
      verification?: Record<string, number>;
    };
    if (!result.committed || result.metadataSha256 !== archive.manifest.metadata.sha256)
      throw new MigrationError("Target returned an incomplete finalize response");
    const verification = result.verification ?? {};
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
      if (verification[key] !== archive.manifest.stats[key])
        throw new MigrationError(
          `Post-import verification mismatch for ${key}: expected ${archive.manifest.stats[key]}, received ${verification[key]}`,
        );
    }
    log(
      `Import committed: ${result.verification?.users} user(s), ${result.verification?.files} file(s), ${result.verification?.totalBytes} byte(s) verified`,
    );
    return { sessionId, manifest: archive.manifest, committed: true, backupPath };
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError(String(error), { code: "import_failed", sessionId });
  }
}

export async function verifyArchiveFile(path: string): Promise<ArchiveBundle> {
  return inspectArchive(path);
}
