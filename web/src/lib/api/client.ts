import createClient from "openapi-fetch";
import type { paths } from "./schema";

export const api = createClient<paths>({
  baseUrl: "/api/v1",
  credentials: "same-origin",
  cache: "no-store",
});
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
export function expectOk(result: { response: Response; error?: unknown }): void {
  if (result.response.ok) return;
  const { status, url } = result.response;
  if (
    status === 401 &&
    typeof window !== "undefined" &&
    !/\/api\/v1\/(auth\/(login|me|password)|setup)(?:\?|$)/.test(url)
  )
    window.dispatchEvent(new Event("davora:session-expired"));
  const e = result.error;
  const detail =
    e && typeof e === "object" && "error" in e && typeof e.error === "string" ? e.error : null;
  const message =
    status === 412
      ? "The resource changed. Refresh before trying again."
      : status === 428
        ? "A current resource version is required. Refresh before trying again."
        : status === 403
          ? "You do not have permission for this operation."
          : (detail ?? `Request failed (${status}).`);
  throw new ApiError(status, message);
}
export function expectData<T>(result: {
  response: Response;
  data?: T;
  error?: unknown;
}): NonNullable<T> {
  expectOk(result);
  if (result.data == null)
    throw new ApiError(result.response.status, "The server returned no data.");
  return result.data;
}
export async function expectRawOk(response: Response): Promise<void> {
  if (response.ok) return;
  let error: unknown;
  try {
    error = await response.json();
  } catch {
    error = null;
  }
  expectOk({ response, error });
}
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed.";
