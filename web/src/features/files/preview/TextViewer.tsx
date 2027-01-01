import { useEffect, useRef, useState } from "react";
import { Check, Copy, FileText, WrapText } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import type { Resource } from "@/lib/api/types";
import { downloadFile } from "../files-api";
import { readTextPreview } from "./api";
import { PreviewFailureView, PreviewLoading, ToolbarPortal } from "./common";
import { failureFromUnknown } from "./errors";
import { MARKDOWN_MAX_BYTES, TEXT_MAX_BYTES, TEXT_PREVIEW_LIMIT_LABEL } from "./limits";
import type { PreviewFailureInfo, PreviewViewerProps } from "./types";

export type TextDocumentState = {
  status: "loading" | "ready" | "error";
  progress?: number;
  text: string;
  truncated: boolean;
  totalBytes: number;
  failure: PreviewFailureInfo | null;
  retry: () => void;
};

export function useTextDocument(
  resource: Resource,
  kind: "text" | "markdown",
  onRestriction: (restricted: boolean) => void,
): TextDocumentState {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [progress, setProgress] = useState<number>();
  const [text, setText] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [totalBytes, setTotalBytes] = useState(resource.size);
  const [failure, setFailure] = useState<PreviewFailureInfo | null>(null);
  const [attempt, setAttempt] = useState(0);
  const restrictionRef = useRef(onRestriction);
  restrictionRef.current = onRestriction;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setStatus("loading");
    setProgress(0);
    setText("");
    setTruncated(false);
    setTotalBytes(resource.size);
    setFailure(null);
    restrictionRef.current(false);
    void readTextPreview(resource, {
      kind,
      signal: controller.signal,
      onProgress: (loaded, total) => {
        const cap = kind === "markdown" ? MARKDOWN_MAX_BYTES : TEXT_MAX_BYTES;
        const target = Math.min(total || cap, cap);
        setProgress(target > 0 ? Math.min(100, (loaded / target) * 100) : undefined);
      },
    })
      .then((result) => {
        if (cancelled) return;
        setText(result.text);
        setTruncated(result.truncated);
        setTotalBytes(result.totalBytes || resource.size);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        const next = failureFromUnknown(error);
        setFailure(next);
        restrictionRef.current(next.restricted);
        setStatus("error");
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [kind, resource.etag, resource.id, resource.size, attempt]);

  return {
    status,
    progress,
    text,
    truncated,
    totalBytes,
    failure,
    retry: () => setAttempt((n) => n + 1),
  };
}

export function TextSurface({
  text,
  wrap,
  className,
}: {
  text: string;
  wrap: boolean;
  className?: string;
}) {
  return (
    <pre
      className={cn(
        "m-0 font-mono text-[13px] leading-6 text-white/90",
        wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
        className,
      )}
    >
      {text}
    </pre>
  );
}

export async function copyToClipboard(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      if (!ok) throw new Error("copy failed");
    }
    toast.success("Copied to clipboard");
  } catch {
    toast.error("Could not copy to clipboard");
  }
}

export function EmptyFile({ resource, onClose }: { resource: Resource; onClose: () => void }) {
  return (
    <div className="mx-auto flex h-full max-w-md flex-col items-center justify-center gap-3 px-6 text-center">
      <span className="grid size-14 place-items-center rounded-full bg-white/10 text-white/80">
        <FileText className="size-7" aria-hidden="true" />
      </span>
      <h2 className="text-base font-medium text-white">This file is empty</h2>
      <p className="text-sm text-white/65">There is no content to preview.</p>
      <Button variant="secondary" onClick={() => downloadFile(resource)}>
        Download
      </Button>
      <Button variant="ghost" className="text-white hover:bg-white/10" onClick={onClose}>
        Back to files
      </Button>
    </div>
  );
}

export function TruncatedNotice({
  resource,
  totalBytes,
  label = TEXT_PREVIEW_LIMIT_LABEL,
}: {
  resource: Resource;
  totalBytes: number;
  label?: string;
}) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300/20 bg-amber-300/10 px-4 py-2 text-xs text-amber-100"
      role="status"
    >
      <span>
        Showing the first {label}
        {totalBytes > 0 ? ` of ${Math.ceil(totalBytes / (1024 * 1024))} MiB` : ""}. Content is
        truncated.
      </span>
      <Button
        variant="ghost"
        size="sm"
        className="h-7 text-amber-50 hover:bg-white/10"
        onClick={() => downloadFile(resource)}
      >
        Download full file
      </Button>
    </div>
  );
}

export default function TextViewer({
  resource,
  toolbar,
  onReload,
  onClose,
  onRestriction,
}: PreviewViewerProps) {
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const state = useTextDocument(resource, "text", onRestriction);

  if (state.status === "loading")
    return <PreviewLoading label="Loading text…" progress={state.progress} />;
  if (state.status === "error" && state.failure)
    return (
      <PreviewFailureView
        failure={state.failure}
        resource={resource}
        onRetry={state.retry}
        onReload={onReload}
        onClose={onClose}
      />
    );
  if (!state.text) return <EmptyFile resource={resource} onClose={onClose} />;

  const tools = (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={wrap}
        aria-label="Wrap lines"
        onClick={() => setWrap((value) => !value)}
      >
        <WrapText data-icon="inline-start" />
        Wrap
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        onClick={() => {
          void copyToClipboard(state.text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </>
  );

  return (
    <>
      <div className="flex h-full min-h-0 w-full flex-col">
        {state.truncated && <TruncatedNotice resource={resource} totalBytes={state.totalBytes} />}
        <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
          <div className="mx-auto min-h-full max-w-4xl rounded-xl border border-white/10 bg-preview-panel">
            <TextSurface
              text={state.text}
              wrap={wrap}
              className={cn("p-4 sm:p-6", !wrap && "w-max min-w-full")}
            />
          </div>
        </div>
      </div>
      <ToolbarPortal toolbar={toolbar}>{tools}</ToolbarPortal>
    </>
  );
}
