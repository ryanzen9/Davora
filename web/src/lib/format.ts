export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const unit = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 3);
  return `${new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(n / 1024 ** unit)} ${["B", "KiB", "MiB", "GiB"][unit]}`;
}
export function parseServerDate(value: string): Date {
  return new Date(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
      ? value.replace(" ", "T") + "Z"
      : value,
  );
}
export function formatDate(value: string): string {
  const date = parseServerDate(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : new Intl.DateTimeFormat("en", {
        month: "short",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).format(date);
}
export function formatDateTime(value: string): string {
  const date = parseServerDate(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : new Intl.DateTimeFormat("en", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone: "UTC",
      }).format(date);
}
