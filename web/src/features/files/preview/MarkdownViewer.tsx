import { useState } from "react";
import { Check, Copy, WrapText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { MarkdownBody } from "./MarkdownBody";
import { PreviewFailureView, PreviewLoading, ToolbarPortal } from "./common";
import {
  EmptyFile,
  TextSurface,
  TruncatedNotice,
  copyToClipboard,
  useTextDocument,
} from "./TextViewer";
import type { PreviewViewerProps } from "./types";

export default function MarkdownViewer({
  resource,
  toolbar,
  onReload,
  onClose,
  onRestriction,
}: PreviewViewerProps) {
  const state = useTextDocument(resource, "markdown", onRestriction);
  const [view, setView] = useState<"preview" | "source">("preview");
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);

  if (state.status === "loading")
    return <PreviewLoading label="Loading Markdown…" progress={state.progress} />;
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

  // Over the preview limit, only truncated source plus download is provided.
  const sourceOnly = state.truncated;
  const showingSource = sourceOnly || view === "source";

  const tools = (
    <>
      {!sourceOnly && (
        <div className="flex items-center gap-1" role="group" aria-label="Markdown view">
          <Button
            variant="ghost"
            size="sm"
            className="text-white hover:bg-white/10"
            aria-pressed={view === "preview"}
            onClick={() => setView("preview")}
          >
            Preview
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-white hover:bg-white/10"
            aria-pressed={view === "source"}
            onClick={() => setView("source")}
          >
            Source
          </Button>
        </div>
      )}
      {showingSource && (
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
      )}
    </>
  );

  return (
    <>
      <div className="flex h-full min-h-0 w-full flex-col">
        {state.truncated && <TruncatedNotice resource={resource} totalBytes={state.totalBytes} />}
        {showingSource ? (
          <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
            <div className="mx-auto min-h-full max-w-4xl rounded-xl border border-white/10 bg-preview-panel">
              <TextSurface
                text={state.text}
                wrap={wrap}
                className={cn("p-4 sm:p-6", !wrap && "w-max min-w-full")}
              />
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto p-3 sm:p-6">
            <article className="mx-auto max-w-3xl">
              <MarkdownBody source={state.text} />
            </article>
          </div>
        )}
      </div>
      <ToolbarPortal toolbar={toolbar}>{tools}</ToolbarPortal>
    </>
  );
}
