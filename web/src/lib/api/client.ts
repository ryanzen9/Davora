import createClient from "openapi-fetch";
import type { paths } from "./schema";

export const api = createClient<paths>({
  baseUrl: "/api/v1",
  credentials: "same-origin",
  cache: "no-store",
});
export class ApiError extends Error {
  readonly code: string | null;
  readonly detail: string | null;
  readonly serverError: boolean;
  constructor(
    public readonly status: number,
    message: string,
    options: { code?: string | null; detail?: string | null } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = options.code ?? null;
    this.detail = options.detail ?? null;
    this.serverError = this.detail !== null;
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
  const code =
    e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : null;
  const message =
    status === 412
      ? "The resource changed. Refresh before trying again."
      : status === 428
        ? "A current resource version is required. Refresh before trying again."
        : status === 403
          ? "You do not have permission for this operation."
          : (detail ?? `Request failed (${status}).`);
  throw new ApiError(status, message, { code, detail });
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
