import { CircleAlert, CircleCheck, LoaderCircle, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { cn } from "cn";
import type { UploadFileProgress } from "./files-api";

export type UploadItemPhase = "waiting" | "uploading" | "complete" | "error" | "skipped";
export type UploadItem = {
  file: File;
  loaded: number;
  total: number;
  phase: UploadItemPhase;
  message?: string;
};

export function createUploadItems(files: File[]): UploadItem[] {
  return files.map((file) => ({
    file,
    loaded: 0,
    total: file.size,
    phase: "waiting",
  }));
}

export function applyUploadProgress(items: UploadItem[], event: UploadFileProgress): UploadItem[] {
  return items.map((item, index) => {
    if (index !== event.index) return item;
    if (event.phase === "complete")
      return {
        ...item,
        loaded: event.loaded,
        total: event.total,
        phase: "complete",
        message: undefined,
      };
    if (event.phase === "error")
      return {
        ...item,
        loaded: event.loaded,
        total: event.total,
        phase: "error",
        message: event.message,
      };
    return {
      ...item,
      loaded: event.loaded,
      total: event.total,
      phase: "uploading",
      message: undefined,
    };
  });
}

export function skipWaitingUploads(items: UploadItem[]): UploadItem[] {
  return items.map((item) =>
    item.phase === "waiting" ? { ...item, phase: "skipped" as const } : item,
  );
}

export function progressPercent(loaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
}

export function uploadItemPercent(item: UploadItem): number {
  if (item.phase === "complete") return 100;
  return progressPercent(item.loaded, item.total);
}

export function uploadOverallPercent(items: UploadItem[]): number {
  if (!items.length) return 0;
  // Weight each item by its bytes, using 1 byte for empty files so waiting empty
  // items still count. Completed items count fully, failed items count bytes sent
  // and skipped items count zero.
  let totalWeight = 0;
  let loadedWeight = 0;
  for (const item of items) {
    const weight = Math.max(item.total, 1);
    totalWeight += weight;
    if (item.phase === "complete") loadedWeight += weight;
    else if (item.phase === "uploading" || item.phase === "error")
      loadedWeight += Math.min(item.loaded, item.total);
  }
  return Math.min(100, Math.floor((loadedWeight / totalWeight) * 100));
}

export function uploadStatusLabel(item: UploadItem): string {
  switch (item.phase) {
    case "waiting":
      return "Waiting";
    case "skipped":
      return "Not uploaded";
    case "complete":
      return "Uploaded";
    case "error":
      return "Failed";
    case "uploading":
      if (item.total > 0 && item.loaded >= item.total) return "Processing…";
      return item.total > 0 ? `Uploading… ${uploadItemPercent(item)}%` : "Uploading…";
  }
}

export function uploadSummary(items: UploadItem[]) {
  const completed = items.filter((item) => item.phase === "complete").length;
  const failed = items.filter((item) => item.phase === "error").length;
  const skipped = items.filter((item) => item.phase === "skipped").length;
  const active = items.some((item) => item.phase === "waiting" || item.phase === "uploading");
  return { completed, failed, skipped, active, total: items.length };
}

export function stripFileNamePrefix(message: string, fileName?: string): string {
  if (!fileName) return message;
  const prefix = `${fileName}: `;
  if (!message.startsWith(prefix)) return message;
  const stripped = message.slice(prefix.length).trim();
  return stripped || message;
}

export function uploadItemErrorMessage(item: UploadItem): string | undefined {
  if (!item.message) return undefined;
  return stripFileNamePrefix(item.message, item.file.name);
}

export function UploadProgressContent({ items }: { items: UploadItem[] }) {
  const overall = uploadOverallPercent(items);
  const summary = uploadSummary(items);
  const allFailed = !summary.active && summary.failed > 0 && summary.completed === 0;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {items.length > 1 && (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {summary.active
                ? `${summary.completed} of ${summary.total} uploaded`
                : `${summary.completed} of ${summary.total} uploaded${summary.failed ? ` · ${summary.failed} failed` : ""}${summary.skipped ? ` · ${summary.skipped} not uploaded` : ""}`}
            </span>
            <span className="shrink-0 tabular-nums">{overall}%</span>
          </div>
          <Progress
            value={overall}
            aria-label="Overall upload progress"
            className={
              allFailed
                ? "bg-destructive/20 [&_[data-slot=progress-indicator]]:bg-destructive"
                : undefined
            }
          />
        </div>
      )}
      <ul className="flex min-w-0 max-h-80 flex-col gap-3 overflow-x-hidden overflow-y-auto">
        {items.map((item, index) => {
          const percent = uploadItemPercent(item);
          const failed = item.phase === "error";
          const active = item.phase === "uploading";
          const icon =
            item.phase === "complete" ? (
              <CircleCheck className="size-4 shrink-0 text-primary" />
            ) : failed ? (
              <CircleAlert className="size-4 shrink-0 text-destructive" />
            ) : item.phase === "skipped" ? (
              <CircleAlert className="size-4 shrink-0 text-muted-foreground" />
            ) : active ? (
              <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" />
            ) : (
              <Upload className="size-4 shrink-0 text-muted-foreground" />
            );
          return (
            <li
              key={index}
              className={cn(
                "flex min-w-0 flex-col gap-2 rounded-lg border p-3",
                failed ? "border-destructive/30 bg-destructive/5" : "border-border/60 bg-muted/25",
              )}
            >
              <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {icon}
                  <span className="min-w-0 flex-1 truncate font-medium" title={item.file.name}>
                    {item.file.name}
                  </span>
                </div>
                <span
                  className={cn(
                    "shrink-0 text-xs font-medium tabular-nums",
                    failed
                      ? "text-destructive"
                      : item.phase === "complete"
                        ? "text-foreground"
                        : "text-muted-foreground",
                  )}
                >
                  {uploadStatusLabel(item)}
                </span>
              </div>
              <Progress
                value={percent}
                aria-label={`Upload progress for ${item.file.name}`}
                aria-valuetext={`${percent}%`}
                className={
                  failed
                    ? "bg-destructive/20 [&_[data-slot=progress-indicator]]:bg-destructive"
                    : undefined
                }
              />
              {failed ? (
                <>
                  <p
                    role="alert"
                    className="min-w-0 text-xs leading-relaxed text-destructive [overflow-wrap:anywhere]"
                  >
                    {uploadItemErrorMessage(item) ?? "Upload failed."}
                  </p>
                  <div className="text-xs text-muted-foreground tabular-nums">
                    {item.loaded > 0 && item.loaded < item.total
                      ? `${formatBytes(item.loaded)} / ${formatBytes(item.total)}`
                      : formatBytes(item.total)}
                  </div>
                </>
              ) : (
                <div className="flex min-w-0 items-center justify-between gap-3 text-xs text-muted-foreground">
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {item.message ??
                      (item.phase === "waiting"
                        ? "Waiting to upload"
                        : item.phase === "skipped"
                          ? "Not uploaded"
                          : item.phase === "complete"
                            ? formatBytes(item.file.size)
                            : active
                              ? item.total > 0 && item.loaded >= item.total
                                ? "Waiting for server response"
                                : "Sending to server"
                              : formatBytes(item.file.size))}
                  </span>
                  {item.phase !== "complete" && (
                    <span className="shrink-0 tabular-nums">
                      {active
                        ? `${formatBytes(item.loaded)} / ${formatBytes(item.total)}`
                        : formatBytes(item.total)}
                    </span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function UploadProgressDialog({
  items,
  busy,
  onClose,
}: {
  items: UploadItem[] | null;
  busy: boolean;
  onClose: () => void;
}) {
  if (!items) return null;
  const summary = uploadSummary(items);
  const title = summary.active
    ? "Uploading files"
    : summary.failed > 0
      ? "Upload finished with errors"
      : "Upload complete";
  const description = summary.active
    ? `${summary.completed} of ${summary.total} uploaded`
    : `${summary.completed} of ${summary.total} uploaded${summary.failed ? ` · ${summary.failed} failed` : ""}${summary.skipped ? ` · ${summary.skipped} not uploaded` : ""}`;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent showCloseButton={!busy} className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription
            aria-live="polite"
            className={items.length > 1 ? "sr-only" : undefined}
          >
            {description}
          </DialogDescription>
        </DialogHeader>
        <UploadProgressContent items={items} />
        <DialogFooter>
          <Button type="button" disabled={busy} onClick={onClose}>
            {busy ? (summary.active ? "Uploading…" : "Refreshing…") : "Close"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
