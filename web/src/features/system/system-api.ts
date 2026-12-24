import { api, expectData } from "@/lib/api/client";
import type { components, operations } from "@/lib/api/schema";
import type { SystemStatus } from "@/lib/api/types";

type StatusResult = {
  response: Response;
  data?: SystemStatus;
  error?: components["schemas"]["Error"] | SystemStatus;
};

export function readSystemStatus(result: StatusResult): SystemStatus {
  // A storage check that could authenticate the caller reports its actual
  // status in a 503 response; other 503 responses are ordinary API errors.
  if (
    result.response.status === 503 &&
    result.error &&
    typeof result.error === "object" &&
    "status" in result.error &&
    result.error.status === "degraded"
  ) {
    return result.error;
  }
  return expectData(result);
}

export function systemStatusKey(sessionId: string) {
  return ["session", sessionId, "system", "status"] as const;
}

export function auditPageKey(sessionId: string, cursor: string | null) {
  return ["session", sessionId, "system", "audit", cursor] as const;
}

export async function fetchSystemStatus(signal?: AbortSignal) {
  return readSystemStatus(await api.GET("/admin/system/status", { signal }));
}

export type AuditPage =
  operations["listAuditEvents"]["responses"][200]["content"]["application/json"];

export async function fetchAuditPage(
  cursor: string | null,
  signal?: AbortSignal,
): Promise<AuditPage> {
  return expectData(
    await api.GET("/admin/audit", {
      params: { query: { limit: 25, ...(cursor === null ? {} : { cursor }) } },
      signal,
    }),
  );
}
