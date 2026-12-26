import {
  ObjectStreamLengthError,
  type DatabaseResult,
  type DatabaseStatement,
  type MetadataDatabase,
  type ObjectGetOptions,
  type ObjectPutOptions,
  type ObjectStorage,
  type StoredObject,
  type StoredObjectMeta,
} from "./types.ts";

function toMeta(object: R2Object): StoredObjectMeta {
  return {
    size: object.size,
    contentType: object.httpMetadata?.contentType ?? null,
  };
}

function toR2PutOptions(options?: ObjectPutOptions): R2PutOptions | undefined {
  return options?.contentType ? { httpMetadata: { contentType: options.contentType } } : undefined;
}

// Preserve raw D1 prepared statement instances so D1Database.batch() and test proxies keep working.
export function createD1Database(db: D1Database): MetadataDatabase {
  return {
    prepare(query: string): DatabaseStatement {
      return db.prepare(query) as unknown as DatabaseStatement;
    },
    batch<T = Record<string, unknown>>(
      statements: DatabaseStatement[],
    ): Promise<DatabaseResult<T>[]> {
      return db.batch<T>(statements as unknown as D1PreparedStatement[]) as Promise<
        DatabaseResult<T>[]
      >;
    },
  };
}

// Delegate each method lazily so partial R2 mock objects (e.g. { put }) remain compatible.
export function createR2ObjectStorage(bucket: R2Bucket): ObjectStorage {
  return {
    async put(
      key: string,
      value: Uint8Array | ArrayBuffer | string,
      options?: ObjectPutOptions,
    ): Promise<StoredObjectMeta | null> {
      const stored = await bucket.put(key, value, toR2PutOptions(options));
      return stored ? toMeta(stored) : null;
    },
    canStreamKnownLength(): boolean {
      return typeof FixedLengthStream !== "undefined";
    },
    async putStream(
      key: string,
      body: ReadableStream<Uint8Array>,
      length: number,
      options?: ObjectPutOptions,
    ): Promise<StoredObjectMeta | null> {
      if (typeof FixedLengthStream === "undefined") {
        throw new Error("FixedLengthStream is unavailable");
      }
      const stream = new FixedLengthStream(length);
      let seen = 0;
      let mismatch: ObjectStreamLengthError | null = null;
      // Track the actual byte count so detectable length mismatches map to a typed error.
      const guard = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > length) {
            mismatch = new ObjectStreamLengthError();
            controller.error(mismatch);
            return;
          }
          controller.enqueue(chunk);
        },
        flush(controller) {
          if (seen !== length) {
            mismatch = new ObjectStreamLengthError();
            controller.error(mismatch);
          }
        },
      });
      try {
        const upload = body.pipeThrough(guard).pipeTo(stream.writable);
        const [stored] = await Promise.all([
          bucket.put(key, stream.readable, toR2PutOptions(options)),
          upload,
        ]);
        return stored ? toMeta(stored) : null;
      } catch (error) {
        if (mismatch) throw mismatch;
        if (error instanceof ObjectStreamLengthError) throw error;
        if (
          error instanceof Error &&
          /length mismatch|FixedLengthStream\s+(?:overflow|underflow|did not receive|exceeded)/i.test(
            error.message,
          )
        ) {
          throw new ObjectStreamLengthError();
        }
        throw error;
      }
    },
    async get(key: string, options?: ObjectGetOptions): Promise<StoredObject | null> {
      const object = (await bucket.get(
        key,
        options?.range ? { range: options.range } : undefined,
      )) as R2ObjectBody | null;
      if (!object) return null;
      return {
        ...toMeta(object),
        // Keep body lazy: probing or reading `body` on a Miniflare proxy marks it used.
        get body() {
          return object.body;
        },
        arrayBuffer: () => object.arrayBuffer(),
      };
    },
    async head(key: string): Promise<StoredObjectMeta | null> {
      const object = await bucket.head(key);
      return object ? toMeta(object) : null;
    },
    async delete(keys: string | string[]): Promise<void> {
      await bucket.delete(keys);
    },
    async probe(): Promise<void> {
      await bucket.list({ limit: 1 });
    },
  };
}
