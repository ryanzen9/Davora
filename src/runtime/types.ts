import type { MetadataDatabase, ObjectStorage } from "../storage/types.ts";

export interface RequestOriginInfo {
  url: URL;
  secure: boolean;
  clientIp: string;
}

export interface DavoraRuntime {
  readonly db: MetadataDatabase;
  readonly files: ObjectStorage;
  readonly adminToken?: string;
  requestOrigin(request: Request): RequestOriginInfo;
}
