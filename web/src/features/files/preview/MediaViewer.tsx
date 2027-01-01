import { useEffect, useRef, useState } from "react";
import { Maximize, Music2, PictureInPicture } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { previewContentUrl } from "../files-api";
import { probePreviewResource } from "./api";
import { PreviewFailureView, PreviewLoading, ToolbarPortal } from "./common";
import { failureDetails, failureFromUnknown } from "./errors";
import type { PreviewFailureInfo, PreviewViewerProps } from "./types";

const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

export default function MediaViewer({
  resource,
  toolbar,
  onReload,
  onClose,
  onRestriction,
  mediaKind,
}: PreviewViewerProps & { mediaKind: "video" | "audio" }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [failure, setFailure] = useState<PreviewFailureInfo | null>(null);
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [rate, setRate] = useState(1);
  const [pipSupported, setPipSupported] = useState(false);
  const mediaRef = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const probeRef = useRef<AbortController | null>(null);
  const onRestrictionRef = useRef(onRestriction);
  onRestrictionRef.current = onRestriction;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    setStatus("loading");
    setLoaded(false);
    setFailure(null);
    onRestrictionRef.current(false);
    void probePreviewResource(resource, mediaKind, controller.signal)
      .then(() => {
        if (cancelled) return;
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled || (error instanceof DOMException && error.name === "AbortError")) return;
        const next = failureFromUnknown(error);
        setFailure(next);
        onRestrictionRef.current(next.restricted);
        setStatus("error");
      });
    return () => {
      cancelled = true;
      controller.abort();
      probeRef.current?.abort();
      probeRef.current = null;
    };
  }, [mediaKind, resource.etag, resource.id, resource.size, retry]);

  useEffect(() => {
    if (status === "ready" && mediaKind === "video") {
      setPipSupported(
        typeof document !== "undefined" &&
          "pictureInPictureEnabled" in document &&
          document.pictureInPictureEnabled,
      );
    }
  }, [mediaKind, status]);

  // Capture the mounted media element while rendering so cleanup can still stop
  // it even if React clears the ref before this effect teardown runs.
  useEffect(() => {
    if (status !== "ready") return;
    const media = mediaRef.current;
    if (!media) return;
    return () => {
      media.pause();
      if (typeof document !== "undefined" && document.pictureInPictureElement === media) {
        void document.exitPictureInPicture?.().catch(() => undefined);
      }
      media.removeAttribute("src");
      media.load();
    };
  }, [mediaKind, resource.etag, resource.id, status]);

  useEffect(() => () => probeRef.current?.abort(), []);

  if (status === "loading") return <PreviewLoading label={`Preparing ${mediaKind}…`} />;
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

  const unavailable = () => {
    // A media element only reports a generic error. Probe once to distinguish a
    // revoked session/grant, changed version or service outage from an
    // unsupported codec. Preserve retryable probe failures and cancel late
    // results when this file is switched away or closed.
    probeRef.current?.abort();
    const controller = new AbortController();
    probeRef.current = controller;
    const corrupt = () => {
      setFailure({
        ...failureDetails("corrupt"),
        message: `This ${mediaKind} file cannot be played. It may use an unsupported codec or be damaged.`,
      });
      onRestrictionRef.current(false);
    };
    void probePreviewResource(resource, mediaKind, controller.signal).then(
      () => {
        if (controller.signal.aborted) return;
        corrupt();
        setStatus("error");
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const next = failureFromUnknown(error);
        setFailure(next);
        onRestrictionRef.current(next.restricted);
        setStatus("error");
      },
    );
  };
  const applyRate = (value: number) => {
    setRate(value);
    if (mediaRef.current) mediaRef.current.playbackRate = value;
  };
  const tools = (
    <>
      <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-white/65">
        Speed
        <select
          aria-label="Playback speed"
          className="h-8 rounded-md border border-white/15 bg-white/5 px-2 text-xs text-white outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          value={rate}
          onChange={(event) => applyRate(Number(event.target.value))}
        >
          {RATES.map((value) => (
            <option key={value} value={value} className="bg-preview-panel text-white">
              {value}×
            </option>
          ))}
        </select>
      </label>
      {mediaKind === "video" && (
        <>
          {pipSupported && (
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-white hover:bg-white/10"
              aria-label="Picture in picture"
              title="Picture in picture"
              onClick={() => {
                const media = mediaRef.current;
                if (!media) return;
                const request = (
                  media as HTMLVideoElement & {
                    requestPictureInPicture?: () => Promise<unknown>;
                  }
                ).requestPictureInPicture;
                if (!request) return;
                void request
                  .call(media)
                  .catch(() => toast.error("Picture in picture is unavailable."));
              }}
            >
              <PictureInPicture />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-white hover:bg-white/10"
            aria-label="Media fullscreen"
            title="Media fullscreen"
            onClick={() => {
              const media = mediaRef.current as
                | (HTMLVideoElement & {
                    requestFullscreen?: () => Promise<void>;
                    webkitEnterFullscreen?: () => void;
                  })
                | null;
              if (!media) return;
              if (media.requestFullscreen) void media.requestFullscreen().catch(() => undefined);
              else media.webkitEnterFullscreen?.();
            }}
          >
            <Maximize />
          </Button>
        </>
      )}
    </>
  );

  return (
    <>
      <div className="flex h-full min-h-0 w-full items-center justify-center p-3 sm:p-6">
        {mediaKind === "video" ? (
          <div className="relative flex h-full w-full items-center justify-center">
            <video
              ref={mediaRef}
              controls
              preload="metadata"
              playsInline
              src={previewContentUrl(resource.id, resource.etag)}
              className="max-h-full max-w-full rounded-lg bg-black"
              aria-label={resource.name}
              onLoadedMetadata={(event) => {
                event.currentTarget.playbackRate = rate;
                setLoaded(true);
              }}
              onCanPlay={() => setLoaded(true)}
              onError={unavailable}
            />
            {!loaded && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35 text-sm text-white/80">
                Loading video…
              </div>
            )}
          </div>
        ) : (
          <div className="w-full max-w-xl rounded-2xl border border-white/10 bg-preview-panel p-5 sm:p-6">
            <div className="mb-5 flex items-center gap-3">
              <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#183e3e] text-[#8ce8d6]">
                <Music2 className="size-5" aria-hidden="true" />
              </span>
              <p className="min-w-0 break-words font-medium text-white">{resource.name}</p>
            </div>
            <audio
              ref={mediaRef}
              controls
              preload="metadata"
              src={previewContentUrl(resource.id, resource.etag)}
              className="w-full"
              aria-label={resource.name}
              onLoadedMetadata={(event) => {
                event.currentTarget.playbackRate = rate;
                setLoaded(true);
              }}
              onCanPlay={() => setLoaded(true)}
              onError={unavailable}
            />
            {!loaded && (
              <p className="mt-3 text-xs text-white/55" role="status">
                Loading audio…
              </p>
            )}
          </div>
        )}
      </div>
      <ToolbarPortal toolbar={toolbar}>{tools}</ToolbarPortal>
    </>
  );
}
