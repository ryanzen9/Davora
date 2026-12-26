export interface DatabaseRunMeta {
  changes: number;
}

export interface DatabaseResult<T = Record<string, unknown>> {
  results: T[];
  meta: DatabaseRunMeta;
}

export interface DatabaseStatement {
  bind(...values: unknown[]): DatabaseStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  first<T = unknown>(column: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: DatabaseRunMeta }>;
}

export interface MetadataDatabase {
  prepare(query: string): DatabaseStatement;
  batch<T = Record<string, unknown>>(statements: DatabaseStatement[]): Promise<DatabaseResult<T>[]>;
}

export interface ObjectRange {
  offset: number;
  length: number;
}

export interface ObjectPutOptions {
  contentType?: string;
}

export interface ObjectGetOptions {
  range?: ObjectRange;
}

export interface ObjectStreamPutOptions extends ObjectPutOptions {
  expectedLength?: number | null;
  maxBytes?: number | null;
}

export interface StoredObjectMeta {
  size: number;
  contentType?: string | null;
}

export interface StoredObject extends StoredObjectMeta {
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export class ObjectStreamLengthError extends Error {
  constructor(message = "Content length mismatch") {
    super(message);
    this.name = "ObjectStreamLengthError";
  }
}

export class ObjectQuotaExceededError extends Error {
  constructor(message = "Storage quota exceeded") {
    super(message);
    this.name = "ObjectQuotaExceededError";
  }
}

export class ObjectInsufficientStorageError extends Error {
  constructor(message = "Insufficient storage") {
    super(message);
    this.name = "ObjectInsufficientStorageError";
  }
}

export interface ObjectStorage {
  put(
    key: string,
    value: Uint8Array | ArrayBuffer | string,
    options?: ObjectPutOptions,
  ): Promise<StoredObjectMeta | null>;
  canStreamKnownLength(): boolean;
  putStream(
    key: string,
    stream: ReadableStream<Uint8Array>,
    length: number,
    options?: ObjectPutOptions,
  ): Promise<StoredObjectMeta | null>;
  putUnboundedStream?(
    key: string,
    stream: ReadableStream<Uint8Array> | null,
    options?: ObjectStreamPutOptions,
  ): Promise<StoredObjectMeta | null>;
  get(key: string, options?: ObjectGetOptions): Promise<StoredObject | null>;
  head(key: string): Promise<StoredObjectMeta | null>;
  delete(keys: string | string[]): Promise<void>;
  probe(): Promise<void>;
}
