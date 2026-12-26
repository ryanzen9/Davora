import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Download, LoaderCircle, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { Resource } from "@/lib/api/types";
import { downloadFile } from "../files-api";
import type { PreviewFailureInfo } from "./types";

export function ToolbarPortal({
  toolbar,
  children,
}: {
  toolbar: HTMLElement | null;
  children: ReactNode;
}) {
  if (!toolbar) return null;
  return createPortal(children, toolbar);
}

export function PreviewLoading({
  label = "Loading preview…",
  progress,
}: {
  label?: string;
  progress?: number;
}) {
  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center gap-3 text-sm text-white/70"
      role="status"
      aria-live="polite"
    >
      <LoaderCircle className="size-7 animate-spin" aria-hidden="true" />
      <span>{label}</span>
      {progress !== undefined && (
        <div
          className="h-1 w-40 overflow-hidden rounded-full bg-white/15"
          aria-label="Loading progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.max(0, Math.min(100, progress)))}
        >
          <div
            className="h-full rounded-full bg-white/80 transition-[width]"
            style={{ width: `${Math.max(2, Math.min(100, progress))}%` }}
          />
        </div>
      )}
    </div>
  );
}

export function PreviewFailureView({
  failure,
  resource,
  onRetry,
  onReload,
  onClose,
}: {
  failure: PreviewFailureInfo;
  resource: Resource;
  onRetry?: () => void;
  onReload?: () => void;
  onClose?: () => void;
}) {
  return (
    <div
      className="mx-auto flex h-full w-full max-w-md flex-col items-center justify-center gap-4 px-6 text-center"
      role="alert"
      data-preview-no-swipe="true"
    >
      <span className="grid size-14 place-items-center rounded-full bg-white/10 text-white/80">
        <AlertTriangle className="size-7" aria-hidden="true" />
      </span>
      <div className="flex flex-col gap-1.5">
        <h2 className="text-base font-medium text-white">{failure.title}</h2>
        <p className="text-sm text-white/65">{failure.message}</p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {failure.canRetry && onRetry && (
          <Button variant="secondary" onClick={onRetry}>
            <RefreshCw data-icon="inline-start" />
            Retry
          </Button>
        )}
        {failure.canReload && onReload && (
          <Button variant="secondary" onClick={onReload}>
            <RotateCcw data-icon="inline-start" />
            Reload
          </Button>
        )}
        {failure.canDownload && (
          <Button variant="secondary" onClick={() => downloadFile(resource)}>
            <Download data-icon="inline-start" />
            Download
          </Button>
        )}
        {(failure.restricted || failure.kind === "notfound") && onClose && (
          <Button variant="ghost" className="text-white hover:bg-white/10" onClick={onClose}>
            Back to files
          </Button>
        )}
      </div>
    </div>
  );
}

export function UnsupportedViewer({
  resource,
  onClose,
}: {
  resource: Resource;
  onClose: () => void;
}) {
  // Reuse the same clear reason and Download affordance for unsupported types.
  const failure: PreviewFailureInfo = {
    kind: "unsupported",
    title: "Preview unavailable",
    message: "This file type is not supported for preview. Download it to open it locally.",
    canRetry: false,
    canReload: false,
    canDownload: true,
    restricted: false,
  };
  return <PreviewFailureView failure={failure} resource={resource} onClose={onClose} />;
}
