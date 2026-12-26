export const IMAGE_MAX_BYTES = 30 * 1024 * 1024;
export const IMAGE_MAX_PIXELS = 40_000_000;
export const PDF_MAX_BYTES = 100 * 1024 * 1024;
export const TEXT_MAX_BYTES = 2 * 1024 * 1024;
export const MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;
export const PDF_MAX_RENDER_PAGES = 3;
export const TEXT_PREVIEW_LIMIT_LABEL = "2 MiB";

export function formatLimit(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
}
