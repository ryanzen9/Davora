import { useState } from "react";
import {
  Copy,
  ExternalLink,
  File,
  FileText,
  Film,
  Folder,
  Globe,
  Image,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { ApiError, errorMessage } from "@/lib/api/client";
import type { Resource } from "@/lib/api/types";
import { getFile, resourceKind } from "@/features/files/files-api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  absolutePublicUrl,
  publishPublicFile,
  publicShareEndpoints,
  unpublishPublicFile,
} from "./public-files-api";

export type ShareLinkField = {
  key: "primary" | "metadata";
  label: string;
  path: string;
  openLabel: string;
};

export function buildShareLinkFields(
  name: string,
  kind: "file" | "directory",
  shareId: string,
): ShareLinkField[] {
  const endpoints = publicShareEndpoints(shareId, kind);
  if (kind === "directory") {
    return [
      {
        key: "primary",
        label: "Folder entries URL",
        path: endpoints.entriesUrl!,
        openLabel: `Open folder entries for ${name} (opens in a new tab)`,
      },
      {
        key: "metadata",
        label: "Metadata URL",
        path: endpoints.url,
        openLabel: `Open metadata for ${name} (opens in a new tab)`,
      },
    ];
  }
  return [
    {
      key: "primary",
      label: "Content URL",
      path: endpoints.contentUrl!,
      openLabel: `Open content for ${name} (opens in a new tab)`,
    },
    {
      key: "metadata",
      label: "Metadata URL",
      path: endpoints.url,
      openLabel: `Open metadata for ${name} (opens in a new tab)`,
    },
  ];
}

export function ShareDialog({
  resource,
  onClose,
  onChanged,
}: {
  resource: Resource;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [shareId, setShareId] = useState<string | null>(resource.publicShareId ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isFolder = resource.kind === "directory";
  const kind = resourceKind(resource);
  const Icon =
    kind === "folder"
      ? Folder
      : kind === "images"
        ? Image
        : kind === "videos"
          ? Film
          : kind === "documents"
            ? FileText
            : File;
  const origin = typeof window === "undefined" ? "https://localhost" : window.location.origin;

  const copy = async (path: string, label: string) => {
    try {
      await navigator.clipboard.writeText(absolutePublicUrl(path, origin));
      toast.success(`${label} copied`);
    } catch {
      toast.error("Could not copy the link. Copy it from the address field instead.");
    }
  };

  const publish = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const created = await publishPublicFile(resource.id);
      setShareId(created.id);
      toast.success(isFolder ? "Folder published" : "File published");
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 409) {
        try {
          const fresh = await getFile(resource.id);
          if (fresh.publicShareId) {
            setShareId(fresh.publicShareId);
            toast.success("Public share loaded");
            onChanged();
            return;
          }
        } catch {
          // Fall through to show the original conflict message.
        }
      }
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const unpublish = async () => {
    if (!shareId || busy) return;
    setBusy(true);
    setError("");
    try {
      await unpublishPublicFile(shareId);
      setShareId(null);
      toast.success(isFolder ? "Folder unpublished" : "File unpublished");
      onChanged();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) {
        setShareId(null);
        toast.success(isFolder ? "Folder unpublished" : "File unpublished");
        onChanged();
        return;
      }
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const fields = shareId ? buildShareLinkFields(resource.name, resource.kind, shareId) : [];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="grid-cols-1 overflow-x-hidden sm:max-w-lg!">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <DialogTitle>{shareId ? "Public share" : "Share publicly"}</DialogTitle>
            {shareId && (
              <Badge variant="accent" className="gap-1">
                <Globe className="size-3" />
                Published
              </Badge>
            )}
          </div>
          <DialogDescription>
            {shareId
              ? isFolder
                ? "Anyone with these links can browse and download files inside this folder and its subfolders without signing in."
                : "Anyone with these links can read this file's metadata and content without signing in."
              : isFolder
                ? "Expose this folder through the read-only public REST API. All current and future files and subfolders inside it will be readable without signing in."
                : "Expose this file through the read-only public REST API without requiring an account session."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 items-center gap-3 rounded-lg border bg-muted/40 p-3">
          <span data-kind={kind} className="grid size-9 shrink-0 place-items-center rounded-lg">
            <Icon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" title={resource.name}>
              {resource.name}
            </p>
            <p className="truncate text-xs text-muted-foreground" title={resource.path}>
              {isFolder ? "Folder" : "File"} · {resource.path}
            </p>
          </div>
        </div>
        {shareId && (
          <div className="flex min-w-0 flex-col gap-3">
            {fields.map((field) => {
              const fullUrl = absolutePublicUrl(field.path, origin);
              return (
                <div key={field.key} className="flex min-w-0 flex-col gap-1.5">
                  <label
                    htmlFor={`public-share-${field.key}`}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {field.label}
                  </label>
                  <div className="flex min-w-0 items-center gap-1.5">
                    <Input
                      id={`public-share-${field.key}`}
                      readOnly
                      value={fullUrl}
                      className="min-w-0 flex-1 font-mono text-xs! md:text-xs!"
                      onFocus={(event) => event.currentTarget.select()}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="shrink-0"
                      title={`Copy ${field.label}`}
                      aria-label={`Copy ${field.label} for ${resource.name}`}
                      onClick={() => void copy(field.path, field.label)}
                    >
                      <Copy />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      className="shrink-0"
                      asChild
                      title={`Open ${field.label}`}
                    >
                      <a
                        href={field.path}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={field.openLabel}
                      >
                        <ExternalLink />
                      </a>
                    </Button>
                  </div>
                </div>
              );
            })}
            {isFolder && (
              <div className="min-w-0 rounded-lg border border-dashed p-3 text-xs text-muted-foreground">
                <p className="font-medium text-foreground">Query parameters</p>
                <p className="mt-1 font-mono break-all">
                  {`?path=/subfolder`}
                  <br />
                  {`/api/v1/public/files/${encodeURIComponent(shareId)}/content?path=/subfolder/file`}
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Unpublishing revokes all public endpoints immediately. The{" "}
              {isFolder ? "folder" : "file"} stays in its owner's workspace.
            </p>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter className={shareId ? "sm:justify-between" : undefined}>
          {shareId ? (
            <>
              <Button
                type="button"
                variant="outline"
                className="text-destructive hover:text-destructive"
                disabled={busy}
                onClick={() => void unpublish()}
              >
                <Trash2 data-icon="inline-start" />
                {busy ? "Unpublishing…" : "Unpublish"}
              </Button>
              <Button type="button" disabled={busy} onClick={onClose}>
                Done
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              <Button type="button" disabled={busy} onClick={() => void publish()}>
                <Globe data-icon="inline-start" />
                {busy ? "Publishing…" : "Publish publicly"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
