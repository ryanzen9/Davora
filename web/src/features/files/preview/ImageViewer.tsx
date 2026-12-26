import { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, RotateCw, ZoomIn, ZoomOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { fetchPreviewArrayBuffer } from "./api";
import { PreviewFailureView, PreviewLoading, ToolbarPortal } from "./common";
import { expectedImageMime, imageDimensionsFromBytes, imageSignatureMime } from "./detect";
import { failureDetails, failureFromUnknown, PreviewFailure } from "./errors";
import { IMAGE_MAX_BYTES, IMAGE_MAX_PIXELS } from "./limits";
import type { PreviewFailureInfo, PreviewViewerProps } from "./types";

type ImageMode = "fit" | "width" | "original" | "custom";
const clampScale = (value: number) => Math.min(8, Math.max(0.05, value));

export default function ImageViewer({
  resource,
  toolbar,
  onReload,
  onClose,
  onRestriction,
}: PreviewViewerProps) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [progress, setProgress] = useState<number>();
  const [failure, setFailure] = useState<PreviewFailureInfo | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [mode, setMode] = useState<ImageMode>("fit");
  const [customScale, setCustomScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [container, setContainer] = useState({ width: 0, height: 0 });
  const [retry, setRetry] = useState(0);
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const onRestrictionRef = useRef(onRestriction);
  onRestrictionRef.current = onRestriction;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let createdUrl: string | null = null;
    setStatus("loading");
    setProgress(0);
    setFailure(null);
    setObjectUrl(null);
    setNatural(null);
    setMode("fit");
    setCustomScale(1);
    setRotation(0);
    onRestrictionRef.current(false);
    if (resource.size === 0) {
      setFailure(failureDetails("empty"));
      setStatus("error");
      return () => controller.abort();
    }
    if (resource.size > IMAGE_MAX_BYTES) {
      setFailure(failureDetails("limit"));
      setStatus("error");
      return () => controller.abort();
    }
    void (async () => {
      try {
        const result = await fetchPreviewArrayBuffer(resource, {
          limitBytes: IMAGE_MAX_BYTES,
          preview: true,
          onProgress: (loaded, total) =>
            setProgress(total > 0 ? Math.min(100, (loaded / total) * 100) : undefined),
          signal: controller.signal,
        });
        if (cancelled) return;
        const signature = imageSignatureMime(result.bytes);
        const expected = expectedImageMime("image", resource);
        if (!signature || (expected && signature !== expected))
          throw new PreviewFailure("unsupported");
        const declared = imageDimensionsFromBytes(result.bytes);
        if (declared && (declared.width <= 0 || declared.height <= 0))
          throw new PreviewFailure("corrupt");
        if (declared && declared.width * declared.height > IMAGE_MAX_PIXELS)
          throw new PreviewFailure("limit");
        const url = URL.createObjectURL(
          new Blob([result.bytes.slice().buffer as ArrayBuffer], { type: signature }),
        );
        createdUrl = url;
        const image = new Image();
        image.decoding = "async";
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () => reject(new PreviewFailure("corrupt"));
          image.src = url;
        });
        if (cancelled) return;
        const width = image.naturalWidth;
        const height = image.naturalHeight;
        if (!width || !height) throw new PreviewFailure("corrupt");
        if (width * height > IMAGE_MAX_PIXELS) throw new PreviewFailure("limit");
        const longImage = height > width * 2;
        setNatural({ width, height });
        setObjectUrl(url);
        setMode(longImage ? "width" : "fit");
        setStatus("ready");
      } catch (error) {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        if (createdUrl) URL.revokeObjectURL(createdUrl);
        const next = failureFromUnknown(error);
        setFailure(next);
        onRestrictionRef.current(next.restricted);
        setStatus("error");
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [resource.id, resource.etag, resource.size, retry]);

  useEffect(() => {
    if (status !== "ready") return;
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setContainer({ width: element.clientWidth, height: element.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [status]);

  const rotated = rotation % 180 !== 0;
  const rotatedWidth = natural ? (rotated ? natural.height : natural.width) : 0;
  const rotatedHeight = natural ? (rotated ? natural.width : natural.height) : 0;
  const availableWidth = Math.max(1, container.width - 24);
  const availableHeight = Math.max(1, container.height - 24);
  const scale = useMemo(() => {
    if (!natural) return 1;
    if (mode === "fit")
      return Math.min(availableWidth / rotatedWidth, availableHeight / rotatedHeight);
    if (mode === "width") return availableWidth / rotatedWidth;
    if (mode === "original") return 1;
    return customScale;
  }, [availableHeight, availableWidth, customScale, mode, natural, rotatedHeight, rotatedWidth]);
  const renderedWidth = rotatedWidth * scale;
  const renderedHeight = rotatedHeight * scale;
  const horizontallyScrollable = renderedWidth > container.width + 1;
  const panActive = horizontallyScrollable || renderedHeight > container.height + 1;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  useEffect(() => {
    if (status !== "ready") return;
    const element = scrollRef.current;
    if (!element) return;
    if (horizontallyScrollable) element.dataset.previewNoSwipe = "true";
    else delete element.dataset.previewNoSwipe;
  }, [horizontallyScrollable, status]);

  // Two-finger pinch zoom for images; single-finger scrolling stays native.
  useEffect(() => {
    if (status !== "ready") return;
    const element = scrollRef.current;
    if (!element) return;
    let startDistance = 0;
    let startScale = 1;
    const distance = (touches: TouchList) =>
      Math.hypot(
        touches[0]!.clientX - touches[1]!.clientX,
        touches[0]!.clientY - touches[1]!.clientY,
      );
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      startDistance = distance(event.touches);
      startScale = scaleRef.current;
    };
    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2 || startDistance <= 0) return;
      event.preventDefault();
      const next = clampScale((startScale * distance(event.touches)) / startDistance);
      setCustomScale(next);
      setMode("custom");
    };
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) startDistance = 0;
    };
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: false });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [status]);

  const zoom = (factor: number) => {
    setCustomScale(clampScale(scale * factor));
    setMode("custom");
  };

  if (status === "loading") return <PreviewLoading label="Loading image…" progress={progress} />;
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
  if (!natural || !objectUrl) return <PreviewLoading label="Loading image…" />;

  const tools = (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={mode === "fit"}
        onClick={() => setMode("fit")}
      >
        Fit
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={mode === "width"}
        onClick={() => setMode("width")}
      >
        Width
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-white hover:bg-white/10"
        aria-pressed={mode === "original"}
        onClick={() => setMode("original")}
      >
        Original
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Zoom out"
        title="Zoom out"
        onClick={() => zoom(1 / 1.25)}
      >
        <ZoomOut />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Zoom in"
        title="Zoom in"
        onClick={() => zoom(1.25)}
      >
        <ZoomIn />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Rotate left"
        title="Rotate left"
        onClick={() => setRotation((r) => (r + 270) % 360)}
      >
        <RotateCcw />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="text-white hover:bg-white/10"
        aria-label="Rotate right"
        title="Rotate right"
        onClick={() => setRotation((r) => (r + 90) % 360)}
      >
        <RotateCw />
      </Button>
      <span className="shrink-0 whitespace-nowrap px-2 text-xs tabular-nums text-white/60">
        {natural.width} × {natural.height} · {Math.round(scale * 100)}%
      </span>
    </>
  );

  return (
    <>
      <div
        ref={scrollRef}
        className={cn(
          "h-full w-full overflow-auto",
          panActive ? (dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-default",
        )}
        style={{ touchAction: "pan-x pan-y" }}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse" || event.button !== 0 || !panActive) return;
          const element = scrollRef.current;
          if (!element) return;
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            left: element.scrollLeft,
            top: element.scrollTop,
          };
          element.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          const element = scrollRef.current;
          if (!drag || !element) return;
          element.scrollLeft = drag.left - (event.clientX - drag.x);
          element.scrollTop = drag.top - (event.clientY - drag.y);
        }}
        onPointerUp={(event) => {
          if (!dragRef.current) return;
          dragRef.current = null;
          setDragging(false);
          scrollRef.current?.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <div
          className="flex items-center justify-center p-3"
          style={{
            width: Math.max(renderedWidth + 24, 1),
            minWidth: "100%",
            height: Math.max(renderedHeight + 24, 1),
            minHeight: "100%",
          }}
        >
          <div
            style={{
              width: renderedWidth,
              height: renderedHeight,
              position: "relative",
              flex: "0 0 auto",
            }}
          >
            <img
              src={objectUrl}
              alt={resource.name}
              draggable={false}
              className="max-w-none select-none"
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                width: natural.width * scale,
                height: natural.height * scale,
                transform: `translate(-50%, -50%) rotate(${rotation}deg)`,
                transformOrigin: "center",
              }}
            />
          </div>
        </div>
      </div>
      <ToolbarPortal toolbar={toolbar}>{tools}</ToolbarPortal>
    </>
  );
}
