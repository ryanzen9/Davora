import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Scan, ZoomIn, ZoomOut } from "lucide-react";
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from "pdfjs-dist";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { previewContentUrl } from "../files-api";
import { PreviewFailureView, PreviewLoading, ToolbarPortal } from "./common";
import { failureDetails, failureFromUnknown, PreviewFailure } from "./errors";
import { PDF_MAX_BYTES, PDF_MAX_RENDER_PAGES } from "./limits";
import type { PreviewFailureInfo, PreviewViewerProps } from "./types";

GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";

type Size = { width: number; height: number };
type ZoomMode = "fit-width" | "fit-page" | "custom";

function pdfFailure(error: unknown): PreviewFailureInfo {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status?: unknown }).status)
      : null;
  if (status === 401 && typeof window !== "undefined")
    window.dispatchEvent(new Event("davora:session-expired"));
  if (status === 401) return failureDetails("expired");
  if (status === 403) return failureDetails("forbidden");
  if (status === 404) return failureDetails("notfound");
  if (status === 412) return failureDetails("updated");
  if (status === 413) return failureDetails("limit");
  if (status === 415) return failureDetails("unsupported");
  if (error instanceof PreviewFailure) return failureDetails(error.kind);
  const name = error instanceof Error ? error.name : "";
  if (name === "PasswordException")
    return {
      ...failureDetails("unsupported"),
      message:
        "This PDF is password protected and cannot be previewed. Download it to open it locally.",
    };
  if (name === "InvalidPDFException" || name === "FormatError") return failureDetails("corrupt");
  if (status === 0 || error instanceof TypeError) return failureDetails("network");
  return failureFromUnknown(error);
}

function PdfPage({
  pdf,
  pageNumber,
  scale,
  active,
  baseSize,
  registerRef,
  onError,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  active: boolean;
  baseSize: Size;
  registerRef: (index: number, element: HTMLDivElement | null) => void;
  onError: (error: unknown) => void;
}) {
  const [naturalSize, setNaturalSize] = useState<Size | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef(onError);
  errorRef.current = onError;

  useEffect(() => {
    if (!active) return;
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let page: PDFPageProxy | null = null;
    let task: RenderTask | null = null;
    host.replaceChildren();
    void (async () => {
      try {
        page = await pdf.getPage(pageNumber);
        if (cancelled) {
          page.cleanup();
          return;
        }
        const unit = page.getViewport({ scale: 1 });
        setNaturalSize({ width: unit.width, height: unit.height });
        const dpr = Math.min(2, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
        const viewport = page.getViewport({ scale: scale * dpr });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        canvas.className = "block max-w-none bg-white";
        canvas.setAttribute("aria-label", `Page ${pageNumber}`);
        host.replaceChildren(canvas);
        const renderTask = page.render({ canvas, viewport, background: "#ffffff" });
        task = renderTask;
        await renderTask.promise;
        if (!cancelled) page.cleanup();
      } catch (error) {
        if (cancelled || (error instanceof Error && error.name === "RenderingCancelledException"))
          return;
        errorRef.current(error);
      }
    })();
    return () => {
      cancelled = true;
      try {
        task?.cancel();
      } catch {
        /* ignore already-finished render task */
      }
      try {
        page?.cleanup();
      } catch {
        /* ignore */
      }
      host.replaceChildren();
    };
  }, [active, pageNumber, pdf, scale]);

  const pageSize = naturalSize ?? baseSize;
  const width = pageSize.width * scale;
  const height = pageSize.height * scale;
  const setWrapper = useCallback(
    (element: HTMLDivElement | null) => registerRef(pageNumber - 1, element),
    [pageNumber, registerRef],
  );
  return (
    <div
      ref={setWrapper}
      data-page-number={pageNumber}
      className={cn(
        "relative mx-auto shrink-0 overflow-hidden rounded-sm shadow-[0_2px_14px_rgba(0,0,0,0.35)]",
        active ? "bg-white" : "bg-white/10",
      )}
      style={{ width: Math.max(1, width), height: Math.max(1, height) }}
    >
      <div ref={hostRef} className="h-full w-full" />
      {!active && (
        <span className="absolute inset-0 grid place-items-center text-xs text-white/30">
          Page {pageNumber}
        </span>
      )}
    </div>
  );
}

export default function PdfViewer({
  resource,
  toolbar,
  onReload,
  onClose,
  onRestriction,
}: PreviewViewerProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [progress, setProgress] = useState<number>();
  const [failure, setFailure] = useState<PreviewFailureInfo | null>(null);
  const [retry, setRetry] = useState(0);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [baseSize, setBaseSize] = useState<Size>({ width: 612, height: 792 });
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit-width");
  const [customScale, setCustomScale] = useState(1);
  const [containerSize, setContainerSize] = useState<Size>({ width: 0, height: 0 });
  const [visibleRange, setVisibleRange] = useState({ first: 0, last: 0 });
  const [horizontalScrollable, setHorizontalScrollable] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const restrictionRef = useRef(onRestriction);
  restrictionRef.current = onRestriction;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let loadingTask: ReturnType<typeof getDocument> | null = null;
    setStatus("loading");
    setProgress(0);
    setFailure(null);
    setPdf(null);
    setNumPages(0);
    setCurrentPage(1);
    setPageInput("1");
    setZoomMode("fit-width");
    setContainerSize({ width: 0, height: 0 });
    setVisibleRange({ first: 0, last: 0 });
    setHorizontalScrollable(false);
    pageRefs.current = [];
    restrictionRef.current(false);
    if (resource.size === 0) {
      setFailure(failureDetails("empty"));
      setStatus("error");
      return () => controller.abort();
    }
    if (resource.size > PDF_MAX_BYTES) {
      setFailure(failureDetails("limit"));
      setStatus("error");
      return () => controller.abort();
    }
    void (async () => {
      try {
        const task = getDocument({
          url: previewContentUrl(resource.id, resource.etag),
          httpHeaders: resource.etag ? { "If-Match": resource.etag } : undefined,
          withCredentials: true,
          rangeChunkSize: 64 * 1024,
          disableAutoFetch: true,
          disableStream: true,
          cMapUrl: "/pdfjs/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "/pdfjs/standard_fonts/",
          wasmUrl: "/pdfjs/wasm/",
        });
        loadingTask = task;
        task.onProgress = ({ loaded, total }: { loaded: number; total?: number }) => {
          if (cancelled) return;
          setProgress(total && total > 0 ? Math.min(100, (loaded / total) * 100) : undefined);
        };
        const document = await task.promise;
        if (cancelled) return;
        const firstPage = await document.getPage(1);
        if (cancelled) {
          firstPage.cleanup();
          return;
        }
        const viewport = firstPage.getViewport({ scale: 1 });
        firstPage.cleanup();
        setBaseSize({ width: viewport.width, height: viewport.height });
        setPdf(document);
        setNumPages(document.numPages);
        setStatus("ready");
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        const next = pdfFailure(error);
        setFailure(next);
        restrictionRef.current(next.restricted);
        setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      void loadingTask?.destroy().catch(() => undefined);
    };
  }, [resource.etag, resource.id, resource.size, retry]);

  const handleRenderError = useCallback((error: unknown) => {
    if (error instanceof Error && error.name === "RenderingCancelledException") return;
    const next = pdfFailure(error);
    setFailure(next);
    restrictionRef.current(next.restricted);
    setStatus("error");
  }, []);

  const syncViewport = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    setHorizontalScrollable(element.scrollWidth > element.clientWidth + 1);
    const rect = element.getBoundingClientRect();
    const center = rect.top + element.clientHeight / 2;
    let nearest = 0;
    let best = Number.POSITIVE_INFINITY;
    pageRefs.current.slice(0, numPages).forEach((page, index) => {
      if (!page) return;
      const r = page.getBoundingClientRect();
      const distance = Math.abs((r.top + r.bottom) / 2 - center);
      if (distance < best) {
        best = distance;
        nearest = index;
      }
    });
    setCurrentPage(nearest + 1);
    setVisibleRange({
      first: Math.max(0, nearest - 1),
      last: Math.min(numPages - 1, nearest + 1),
    });
  }, [numPages]);

  useEffect(() => {
    if (status !== "ready") return;
    const element = scrollRef.current;
    if (!element) return;
    const update = () => {
      setContainerSize({ width: element.clientWidth, height: element.clientHeight });
      requestAnimationFrame(syncViewport);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [numPages, status, syncViewport]);

  useEffect(() => {
    setPageInput(String(currentPage));
  }, [currentPage]);

  const availableWidth = Math.max(100, containerSize.width - 32);
  const availableHeight = Math.max(100, containerSize.height - 32);
  const scale =
    zoomMode === "fit-width"
      ? availableWidth / baseSize.width
      : zoomMode === "fit-page"
        ? Math.min(availableWidth / baseSize.width, availableHeight / baseSize.height)
        : customScale;

  useEffect(() => {
    if (status !== "ready") return;
    const frame = requestAnimationFrame(syncViewport);
    return () => cancelAnimationFrame(frame);
  }, [scale, status, syncViewport]);

  const renderedPages = useMemo(() => {
    if (numPages === 0) return [];
    const pages = new Set<number>();
    const center = Math.min(numPages - 1, Math.max(0, currentPage - 1));
    pages.add(center);
    for (
      let i = visibleRange.first;
      i <= visibleRange.last && pages.size < PDF_MAX_RENDER_PAGES;
      i++
    )
      pages.add(i);
    for (let distance = 1; distance <= 2 && pages.size < PDF_MAX_RENDER_PAGES; distance++) {
      if (center - distance >= 0) pages.add(center - distance);
      if (center + distance < numPages && pages.size < PDF_MAX_RENDER_PAGES)
        pages.add(center + distance);
    }
    return [...pages].sort((a, b) => a - b);
  }, [currentPage, numPages, visibleRange]);

  const registerRef = useCallback((index: number, element: HTMLDivElement | null) => {
    pageRefs.current[index] = element;
  }, []);

  const goToPage = (target: number) => {
    if (!numPages) return;
    const page = Math.min(numPages, Math.max(1, target));
    setCurrentPage(page);
    setPageInput(String(page));
    const container = scrollRef.current;
    const element = pageRefs.current[page - 1];
    if (container && element) {
      const top =
        element.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop;
      container.scrollTo({ top: Math.max(0, top - 16), behavior: "auto" });
    }
  };

  const commitPageInput = () => {
    const value = Number.parseInt(pageInput, 10);
    if (Number.isFinite(value)) goToPage(value);
    else setPageInput(String(currentPage));
  };

  const zoomBy = (factor: number) => {
    setCustomScale(Math.min(5, Math.max(0.1, scale * factor)));
    setZoomMode("custom");
  };

  if (status === "loading" || (!pdf && status !== "error"))
    return <PreviewLoading label="Loading PDF…" progress={progress} />;
  if (status === "error" && failure)
    return (
      <PreviewFailureView
        failure={failure}
        resource={resource}
        onRetry={() => setRetry((n) => n + 1)}
        onReload={onReload}
        onClose={onClose}
      />
    );
  if (!pdf || numPages === 0) return <PreviewLoading label="Loading PDF…" />;

  const tools = (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Previous page"
        title="Previous page"
        disabled={currentPage <= 1}
        onClick={() => goToPage(currentPage - 1)}
      >
        <ChevronLeft />
      </Button>
      <label className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-white/70">
        Page
        <input
          type="number"
          min={1}
          max={numPages}
          value={pageInput}
          aria-label="Page number"
          className="h-8 w-14 rounded-md border border-white/15 bg-white/5 px-2 text-center text-xs text-white outline-none focus-visible:ring-2 focus-visible:ring-white/60 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
          onChange={(event) => setPageInput(event.target.value)}
          onBlur={commitPageInput}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitPageInput();
              event.currentTarget.blur();
            }
          }}
        />
        / {numPages}
      </label>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Next page"
        title="Next page"
        disabled={currentPage >= numPages}
        onClick={() => goToPage(currentPage + 1)}
      >
        <ChevronRight />
      </Button>
      <span className="mx-1 h-4 w-px shrink-0 bg-white/15" aria-hidden="true" />
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={zoomMode === "fit-width"}
        onClick={() => setZoomMode("fit-width")}
      >
        Fit width
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={zoomMode === "fit-page"}
        onClick={() => setZoomMode("fit-page")}
      >
        <Scan data-icon="inline-start" />
        Fit page
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Zoom out"
        title="Zoom out"
        onClick={() => zoomBy(1 / 1.2)}
      >
        <ZoomOut />
      </Button>
      <span className="shrink-0 whitespace-nowrap px-1 text-xs tabular-nums text-white/60">
        {Math.round(scale * 100)}%
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Zoom in"
        title="Zoom in"
        onClick={() => zoomBy(1.2)}
      >
        <ZoomIn />
      </Button>
    </>
  );

  return (
    <>
      <div
        ref={scrollRef}
        className="h-full w-full overflow-auto bg-preview-canvas p-4"
        data-preview-no-swipe={horizontalScrollable ? "true" : undefined}
        onScroll={() => {
          // Defer layout reads to the next frame while preserving smooth scrolling.
          requestAnimationFrame(syncViewport);
        }}
      >
        <div className="flex flex-col items-center gap-4">
          {Array.from({ length: numPages }, (_, index) => (
            <PdfPage
              key={index + 1}
              pdf={pdf}
              pageNumber={index + 1}
              scale={scale}
              active={renderedPages.includes(index)}
              baseSize={baseSize}
              registerRef={registerRef}
              onError={handleRenderError}
            />
          ))}
        </div>
      </div>
      <ToolbarPortal toolbar={toolbar}>{tools}</ToolbarPortal>
    </>
  );
}
