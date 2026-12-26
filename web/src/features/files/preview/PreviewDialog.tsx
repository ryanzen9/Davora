import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Download, Info, X } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { Resource } from "@/lib/api/types";
import { errorMessage } from "@/lib/api/client";
import { formatBytes, formatDate } from "@/lib/format";
import { downloadFile, getFile } from "../files-api";
import { previewKind } from "./detect";
import { PreviewLoading, UnsupportedViewer } from "./common";
import ImageViewer from "./ImageViewer";
import MediaViewer from "./MediaViewer";
import TextViewer from "./TextViewer";
import { escapeAction, movePreviewIndex, shouldIgnorePreviewShortcut } from "./shortcuts";
import type { PreviewViewerProps } from "./types";

const PdfViewer = lazy(() => import("./PdfViewer"));
const MarkdownViewer = lazy(() => import("./MarkdownViewer"));

export type PreviewDialogProps = {
  initialId: string;
  files: Resource[];
  onClose: () => void;
};

export function PreviewDialog({ initialId, files, onClose }: PreviewDialogProps) {
  const [items, setItems] = useState<Resource[]>(() => {
    const list = files.filter((item) => item.kind === "file");
    if (!list.some((item) => item.id === initialId)) {
      const extra = files.find((item) => item.id === initialId && item.kind === "file");
      if (extra) list.push(extra);
    }
    return list;
  });
  const [index, setIndex] = useState(() => {
    const found = items.findIndex((item) => item.id === initialId);
    return found >= 0 ? found : 0;
  });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [restricted, setRestricted] = useState(false);
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
  const swipe = useRef<{
    x: number;
    y: number;
    time: number;
    multi: boolean;
    blocked: boolean;
  } | null>(null);
  const resource = items[index];

  useEffect(() => {
    setRestricted(false);
  }, [resource?.id, resource?.etag]);

  const closePreview = useCallback(() => {
    if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => undefined);
    }
    onClose();
  }, [onClose]);

  const toggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      /* Fullscreen can be rejected by browser policy or unavailable on the device. */
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") return;
      if (shouldIgnorePreviewShortcut(event.target, event.key)) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setIndex((current) => movePreviewIndex(current, -1, items.length));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setIndex((current) => movePreviewIndex(current, 1, items.length));
      } else if (event.key.toLowerCase() === "f" && !event.repeat) {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items.length, toggleFullscreen]);

  const reloadCurrent = useCallback(async () => {
    if (!resource) return;
    try {
      const updated = await getFile(resource.id);
      setItems((current) => current.map((item) => (item.id === updated.id ? updated : item)));
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }, [resource]);

  const onRestriction = useCallback((value: boolean) => setRestricted(value), []);

  if (!resource)
    return (
      <Dialog open onOpenChange={(open) => !open && closePreview()}>
        <DialogContent
          data-preview-dialog
          className="fixed inset-0 top-0 left-0 z-50 flex h-dvh w-screen max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 bg-[#18191b] p-0 text-white ring-0 sm:max-w-none"
        >
          <DialogTitle className="sr-only">File preview</DialogTitle>
          <DialogDescription className="sr-only">Read-only file preview</DialogDescription>
          <PreviewLoading label="No file available to preview." />
          <Button
            className="absolute top-4 right-4 text-white hover:bg-white/10"
            variant="ghost"
            aria-label="Close preview"
            onClick={closePreview}
          >
            <X />
          </Button>
        </DialogContent>
      </Dialog>
    );

  const kind = previewKind(resource);
  const viewerProps: PreviewViewerProps = {
    resource,
    toolbar,
    onReload: () => void reloadCurrent(),
    onClose: closePreview,
    onRestriction,
  };
  const viewerKey = `${resource.id}:${resource.etag}`;
  let viewer: ReactNode;
  if (kind === "unsupported")
    viewer = <UnsupportedViewer resource={resource} onClose={closePreview} />;
  else if (kind === "image") viewer = <ImageViewer key={viewerKey} {...viewerProps} />;
  else if (kind === "pdf") viewer = <PdfViewer key={viewerKey} {...viewerProps} />;
  else if (kind === "video")
    viewer = <MediaViewer key={viewerKey} {...viewerProps} mediaKind="video" />;
  else if (kind === "audio")
    viewer = <MediaViewer key={viewerKey} {...viewerProps} mediaKind="audio" />;
  else if (kind === "text") viewer = <TextViewer key={viewerKey} {...viewerProps} />;
  else viewer = <MarkdownViewer key={viewerKey} {...viewerProps} />;

  const go = (delta: -1 | 1) => {
    setIndex((current) => movePreviewIndex(current, delta, items.length));
  };

  const handleEscape = (event: Event) => {
    event.preventDefault();
    const action = escapeAction({
      fullscreen: Boolean(document.fullscreenElement),
      detailsOpen,
    });
    if (action === "exit-fullscreen") void document.exitFullscreen?.().catch(() => undefined);
    else if (action === "close-details") setDetailsOpen(false);
    else closePreview();
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) {
      if (swipe.current) swipe.current.multi = true;
      return;
    }
    const target = event.target;
    const blocked =
      target instanceof Element &&
      !!target.closest(
        "video,audio,input,select,textarea,button,a,[data-preview-no-swipe='true'],[role='slider'],[role='tab']",
      );
    swipe.current = {
      x: event.touches[0]!.clientX,
      y: event.touches[0]!.clientY,
      time: Date.now(),
      multi: false,
      blocked,
    };
  };
  const onTouchMove = (event: ReactTouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1 && swipe.current) swipe.current.multi = true;
  };
  const onTouchEnd = (event: ReactTouchEvent<HTMLDivElement>) => {
    const start = swipe.current;
    swipe.current = null;
    if (!start || start.blocked || start.multi) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) >= 64 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - start.time < 700) {
      go(dx < 0 ? 1 : -1);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && closePreview()}>
      <DialogContent
        data-preview-dialog
        showCloseButton={false}
        className="fixed inset-0 top-0 left-0 z-50 flex h-dvh w-screen max-h-none max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-none border-0 bg-[#18191b] p-0 text-white ring-0 sm:max-w-none data-open:zoom-in-100 data-closed:zoom-out-100"
        onEscapeKeyDown={handleEscape}
        aria-describedby={undefined}
      >
        <DialogDescription className="sr-only">
          Read-only preview of {resource.name}
        </DialogDescription>
        <header className="flex h-16 shrink-0 items-center gap-1 border-b border-white/10 px-2 sm:gap-2 sm:px-5">
          <Button
            variant="ghost"
            size="icon"
            className="text-white hover:bg-white/10"
            aria-label="Back to files"
            title="Back to files"
            onClick={closePreview}
          >
            <ArrowLeft />
          </Button>
          <DialogTitle
            className="min-w-0 flex-1 truncate text-left text-sm font-medium text-white"
            title={resource.name}
          >
            {resource.name}
          </DialogTitle>
          <span className="hidden shrink-0 text-xs tabular-nums text-white/60 sm:inline">
            {formatBytes(resource.size)}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="text-white hover:bg-white/10"
            aria-label="File details"
            title="File details"
            aria-pressed={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <Info />
          </Button>
          {!restricted && (
            <Button
              variant="ghost"
              size="sm"
              className="text-white hover:bg-white/10"
              aria-label="Download"
              title="Download"
              onClick={() => downloadFile(resource)}
            >
              <Download data-icon="inline-start" />
              <span className="hidden sm:inline">Download</span>
            </Button>
          )}
          <span className="hidden h-5 w-px shrink-0 bg-white/15 sm:block" aria-hidden="true" />
          <Button
            variant="ghost"
            size="icon"
            className="text-white hover:bg-white/10"
            aria-label="Close preview"
            title="Close preview"
            onClick={closePreview}
          >
            <X />
          </Button>
        </header>
        <div
          className="relative flex min-h-0 flex-1"
          data-preview-stage
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={onTouchEnd}
          onTouchCancel={() => {
            swipe.current = null;
          }}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <Suspense fallback={<PreviewLoading label="Loading preview…" />}>{viewer}</Suspense>
          </div>
          {detailsOpen && (
            <aside
              className="absolute inset-y-0 right-0 z-20 w-[min(18rem,85vw)] overflow-auto border-l border-white/10 bg-[#212225] p-5 shadow-2xl md:static md:z-auto md:w-72 md:shrink-0 md:shadow-none"
              aria-label="File details"
            >
              <div className="mb-5 flex items-center justify-between">
                <h2 className="text-sm font-medium text-white">Details</h2>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-white hover:bg-white/10"
                  aria-label="Close details"
                  title="Close details"
                  onClick={() => setDetailsOpen(false)}
                >
                  <X />
                </Button>
              </div>
              <dl className="flex flex-col gap-4 text-sm">
                {(
                  [
                    ["Location", resource.path],
                    ["Size", formatBytes(resource.size)],
                    ["Modified", formatDate(resource.modifiedAt)],
                    ["Access", resource.permission === "write" ? "Read & write" : "Read only"],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="flex flex-col gap-1">
                    <dt className="text-xs text-white/50">{label}</dt>
                    <dd className="break-words text-white/85">{value}</dd>
                  </div>
                ))}
              </dl>
            </aside>
          )}
        </div>
        <footer className="flex h-16 shrink-0 items-center gap-2 border-t border-white/10 px-2 sm:px-5">
          <div
            ref={setToolbar}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          />
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon"
              className="text-white hover:bg-white/10"
              aria-label="Previous file"
              title="Previous file"
              disabled={index <= 0}
              onClick={() => go(-1)}
            >
              <ChevronLeft />
            </Button>
            <output
              className="min-w-12 whitespace-nowrap text-center text-xs tabular-nums text-white/75"
              aria-live="polite"
              aria-label="File position"
            >
              {index + 1} / {items.length}
            </output>
            <Button
              variant="ghost"
              size="icon"
              className="text-white hover:bg-white/10"
              aria-label="Next file"
              title="Next file"
              disabled={index >= items.length - 1}
              onClick={() => go(1)}
            >
              <ChevronRight />
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
