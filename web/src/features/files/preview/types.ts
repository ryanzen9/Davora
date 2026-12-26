import type { Resource } from "@/lib/api/types";

export type PreviewViewerKind = "image" | "pdf" | "video" | "audio" | "text" | "markdown";
export type PreviewKind = PreviewViewerKind | "unsupported";
export type PreviewFailureKind =
  | "unsupported"
  | "encoding"
  | "corrupt"
  | "limit"
  | "updated"
  | "network"
  | "forbidden"
  | "notfound"
  | "expired"
  | "empty"
  | "unknown";

export type PreviewFailureInfo = {
  kind: PreviewFailureKind;
  title: string;
  message: string;
  canRetry: boolean;
  canReload: boolean;
  canDownload: boolean;
  restricted: boolean;
};

export type PreviewViewerProps = {
  resource: Resource;
  toolbar: HTMLElement | null;
  onReload: () => void;
  onClose: () => void;
  onRestriction: (restricted: boolean) => void;
};
