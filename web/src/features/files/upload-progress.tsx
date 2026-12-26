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

export function UploadProgressContent({ items }: { items: UploadItem[] }) {
  const overall = uploadOverallPercent(items);
  const summary = uploadSummary(items);
  return (
    <div className="flex flex-col gap-4">
      {items.length > 1 && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {summary.active
                ? `${summary.completed} of ${summary.total} uploaded`
                : `${summary.completed} of ${summary.total} uploaded${summary.failed ? ` · ${summary.failed} failed` : ""}${summary.skipped ? ` · ${summary.skipped} not uploaded` : ""}`}
            </span>
            <span className="shrink-0 tabular-nums">{overall}%</span>
          </div>
          <Progress value={overall} aria-label="Overall upload progress" />
        </div>
      )}
      <ul className="flex max-h-80 flex-col gap-4 overflow-y-auto">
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
            <li key={index} className="flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3 text-sm">
                <div className="flex min-w-0 items-center gap-2">
                  {icon}
                  <span className="truncate font-medium">{item.file.name}</span>
                </div>
                <span
                  className={cn(
                    "shrink-0 text-xs tabular-nums",
                    failed ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {uploadStatusLabel(item)}
                </span>
              </div>
              <Progress
                value={percent}
                aria-label={`Upload progress for ${item.file.name}`}
                aria-valuetext={`${percent}%`}
              />
              <div className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
                <span className={cn("min-w-0 break-words", failed && "text-destructive")}>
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
                <span className="shrink-0 tabular-nums">
                  {formatBytes(item.loaded)} / {formatBytes(item.total)}
                </span>
              </div>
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
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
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
