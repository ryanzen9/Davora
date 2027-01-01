import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  File,
  FileJson,
  FileText,
  Film,
  Folder,
  Globe,
  Image,
  Plus,
  RefreshCw,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { api, errorMessage, expectData } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import type { AdminPublicFile, Resource, ResourceRoot } from "@/lib/api/types";
import { formatBytes, formatDate, formatDateTime } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { More, QueryNotice, useAction, useRoots } from "@/features/account/shared";
import { resourceKind } from "@/features/files/files-api";
import {
  absolutePublicUrl,
  fetchAllPublishedResourceIds,
  fetchPublicFilePage,
  fileTypeLabel,
  publicFilesQueryKey,
  publishPublicFileBatch,
  unpublishPublicFile,
  type CatalogPage,
} from "./public-files-api";

const categoryIcon = (file: Pick<AdminPublicFile, "name" | "kind" | "contentType">): LucideIcon => {
  if (file.kind === "directory") return Folder;
  const type = file.contentType?.toLowerCase() ?? "";
  const name = file.name.toLowerCase();
  if (type.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif|heic|bmp|tiff?)$/.test(name))
    return Image;
  if (type.startsWith("video/") || /\.(mp4|mov|mkv|avi|webm|m4v)$/.test(name)) return Film;
  if (
    type.startsWith("text/") ||
    type === "application/pdf" ||
    /\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|json|xml)$/.test(name)
  )
    return FileText;
  return File;
};

export function PublicPage() {
  const { session } = useSession();
  if (!session.capabilities.managePublic) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        You do not have permission to manage public shares.
      </p>
    );
  }
  return <PublicWorkspace key={session.id} sessionId={session.id} />;
}

function PublicWorkspace({ sessionId }: { sessionId: string }) {
  const query = useInfiniteQuery({
    queryKey: publicFilesQueryKey(sessionId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fetchPublicFilePage(pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const files = useMemo(() => query.data?.pages.flatMap((page) => page.files) ?? [], [query.data]);
  const publishedIds = useMemo(() => new Set(files.map((file) => file.resourceId)), [files]);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [unpublishing, setUnpublishing] = useState<AdminPublicFile | null>(null);
  const action = useAction();
  const copy = async (path: string, label: string) => {
    try {
      await navigator.clipboard.writeText(absolutePublicUrl(path, window.location.origin));
      toast.success(`${label} copied`);
    } catch {
      toast.error("Could not copy the link. Copy it from the address field instead.");
    }
  };
  const refreshing = query.isFetching;
  return (
    <section className="@container/workspace flex flex-col gap-5 min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Public API</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Choose specific files or folders to expose through a read-only REST API without signing
            in.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="lg"
            disabled={refreshing || action.busy}
            onClick={() => void query.refetch()}
          >
            <RefreshCw
              data-icon="inline-start"
              className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined}
            />
            {refreshing ? "Refreshing…" : "Refresh"}
          </Button>
          <Button size="lg" disabled={action.busy} onClick={() => setBrowserOpen(true)}>
            <Plus data-icon="inline-start" />
            Publish files & folders
          </Button>
        </div>
      </div>
      <Card className="workspace-panel min-w-0">
        <CardHeader>
          <CardTitle>Published items</CardTitle>
          <CardDescription>
            {query.data
              ? `${files.length} published item${files.length === 1 ? "" : "s"}${query.hasNextPage ? " — more available" : ""}. API responses never include an account session.`
              : "Files and folders readable from /api/v1/public/files"}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          <div className="px-4">
            <QueryNotice
              pending={query.isPending}
              error={query.error}
              retry={() => void query.refetch()}
            >
              {!files.length && (
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Globe />
                    </EmptyMedia>
                    <EmptyTitle>No files or folders are public</EmptyTitle>
                    <EmptyDescription>
                      Publish selected files or folders to make their metadata and contents
                      available at read-only public REST endpoints.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button onClick={() => setBrowserOpen(true)}>
                      <Plus data-icon="inline-start" />
                      Publish files & folders
                    </Button>
                  </EmptyContent>
                </Empty>
              )}
            </QueryNotice>
          </div>
          {files.length > 0 && (
            <PublishedFilesTable
              files={files}
              busy={action.busy}
              onCopy={(path, label) => void copy(path, label)}
              onUnpublish={(file) => {
                action.setError("");
                setUnpublishing(file);
              }}
            />
          )}
          {files.length > 0 && (
            <div className="px-4 pt-4">
              <More
                hasMore={!!query.hasNextPage}
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              />
            </div>
          )}
        </CardContent>
      </Card>
      {browserOpen && (
        <PublishFilesDialog
          sessionId={sessionId}
          publishedIds={publishedIds}
          close={() => setBrowserOpen(false)}
        />
      )}
      <AlertDialog
        open={!!unpublishing}
        onOpenChange={(open) => {
          if (!open && !action.busy) setUnpublishing(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unpublish {unpublishing?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {unpublishing?.kind === "directory"
                ? "Its listing, metadata and file download endpoints will return 404 immediately. The folder stays in its owner's workspace."
                : "Its metadata and content endpoints will return 404 immediately. The file stays in its owner's workspace."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={action.busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={action.busy}
              onClick={(event) => {
                event.preventDefault();
                if (!unpublishing) return;
                const file = unpublishing;
                void action.run(
                  async () => {
                    await unpublishPublicFile(file.id);
                    setUnpublishing(null);
                  },
                  file.kind === "directory" ? "Folder unpublished" : "File unpublished",
                );
              }}
            >
              {action.busy ? "Unpublishing…" : "Unpublish"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {action.error && !unpublishing && (
        <p role="alert" className="text-sm text-destructive">
          {action.error}
        </p>
      )}
      <span className="sr-only" aria-live="polite">
        {files.length} published items
      </span>
    </section>
  );
}

export function PublishedFilesTable({
  files,
  busy = false,
  onCopy,
  onUnpublish,
}: {
  files: AdminPublicFile[];
  busy?: boolean;
  onCopy: (path: string, label: string) => void;
  onUnpublish: (file: AdminPublicFile) => void;
}) {
  return (
    <Table className="published-table" aria-label="Published items">
      <TableHeader>
        <TableRow>
          <TableHead className="pl-4">Item</TableHead>
          <TableHead className="hidden @min-[38rem]/workspace:table-cell">Type</TableHead>
          <TableHead className="w-24">Size</TableHead>
          <TableHead className="hidden @min-[48rem]/workspace:table-cell">
            Published (UTC)
          </TableHead>
          <TableHead className="w-36 pr-4">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {files.map((file) => {
          const Icon = categoryIcon(file);
          const isFolder = file.kind === "directory";
          const displayEndpoint = isFolder ? (file.entriesUrl ?? file.url) : file.url;
          const primaryCopyPath = isFolder
            ? (file.entriesUrl ?? file.url)
            : (file.contentUrl ?? file.url);
          return (
            <TableRow key={file.id} className="h-16">
              <TableCell className="pl-4 max-w-[280px]">
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    data-kind={resourceKind(file)}
                    className="grid size-8 shrink-0 place-items-center rounded-lg"
                  >
                    <Icon className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate font-medium" title={file.name}>
                      {file.name}
                    </p>
                    <p
                      className="truncate text-xs text-muted-foreground"
                      title={`${file.ownerUsername}: ${file.path}`}
                    >
                      {file.path}
                    </p>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {displayEndpoint}
                    </p>
                  </div>
                </div>
              </TableCell>
              <TableCell className="hidden @min-[38rem]/workspace:table-cell">
                <span className="text-muted-foreground">{fileTypeLabel(file)}</span>
              </TableCell>
              <TableCell className="tabular-nums text-muted-foreground">
                {isFolder ? "—" : formatBytes(file.size)}
              </TableCell>
              <TableCell
                className="hidden @min-[48rem]/workspace:table-cell text-muted-foreground whitespace-nowrap"
                title={formatDateTime(file.publishedAt)}
              >
                {formatDate(file.publishedAt)}
              </TableCell>
              <TableCell className="pr-4">
                <div className="flex items-center justify-end gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    asChild
                    title={isFolder ? "Open folder entries endpoint" : "Open metadata endpoint"}
                  >
                    <a
                      href={displayEndpoint}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={
                        isFolder
                          ? `Open folder entries for ${file.name} (opens in a new tab)`
                          : `Open metadata for ${file.name} (opens in a new tab)`
                      }
                    >
                      <ExternalLink />
                    </a>
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    title={isFolder ? "Copy folder entries URL" : "Copy content URL"}
                    aria-label={
                      isFolder
                        ? `Copy folder entries URL for ${file.name}`
                        : `Copy content URL for ${file.name}`
                    }
                    onClick={() =>
                      onCopy(primaryCopyPath, isFolder ? "Folder API URL" : "Content URL")
                    }
                  >
                    <Copy />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    title="Copy metadata URL"
                    aria-label={`Copy metadata URL for ${file.name}`}
                    onClick={() => onCopy(file.url, "Metadata URL")}
                  >
                    <FileJson />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-destructive hover:text-destructive"
                    title="Unpublish"
                    aria-label={`Unpublish ${file.name}`}
                    disabled={busy}
                    onClick={() => onUnpublish(file)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

type Selection = Map<string, Resource>;

function SpaceChooser({
  roots,
  onChoose,
}: {
  roots: ResourceRoot[];
  onChoose: (root: ResourceRoot) => void;
}) {
  return (
    <div className="flex max-h-72 flex-col gap-1 overflow-y-auto rounded-lg border p-2">
      {roots.length ? (
        roots.map((root) => (
          <Button
            key={root.id}
            type="button"
            variant="ghost"
            className="w-full justify-start text-left"
            onClick={() => onChoose(root)}
          >
            <Folder className="text-folder" />
            <span className="flex-1 truncate">{root.name}</span>
            <ChevronRight />
          </Button>
        ))
      ) : (
        <p className="p-2 text-xs text-muted-foreground">No spaces available.</p>
      )}
    </div>
  );
}

function PublishFilesDialog({
  sessionId,
  publishedIds,
  close,
}: {
  sessionId: string;
  publishedIds: Set<string>;
  close: () => void;
}) {
  const roots = useRoots();
  const queryClient = useQueryClient();
  const allPublished = useQuery({
    queryKey: [...publicFilesQueryKey(sessionId), "published-resource-ids"],
    queryFn: ({ signal }) => fetchAllPublishedResourceIds(signal),
  });
  const knownPublishedIds = useMemo(() => {
    const ids = new Set(publishedIds);
    if (allPublished.data) for (const id of allPublished.data) ids.add(id);
    return ids;
  }, [allPublished.data, publishedIds]);
  const [stack, setStack] = useState<{ id: string; name: string }[]>([]);
  const current = stack[stack.length - 1];
  const [selected, setSelected] = useState<Selection>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const catalog = useInfiniteQuery({
    queryKey: [...publicFilesQueryKey(sessionId), "catalog", current?.id],
    enabled: !!current,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      expectData(
        await api.GET("/resources", {
          params: {
            query: {
              parentId: current!.id,
              limit: 50,
              sort: "name",
              order: "asc",
              cursor: pageParam,
            },
          },
          signal,
        }),
      ) as CatalogPage,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const items = useMemo(
    () => catalog.data?.pages.flatMap((page) => page.items) ?? [],
    [catalog.data],
  );
  const directories = items.filter((item) => item.kind === "directory");
  const files = items.filter((item) => item.kind === "file");
  const currentPath = current
    ? (catalog.data?.pages[0]?.directory?.path ?? current.name)
    : "Spaces";
  const toggle = (resource: Resource) => {
    if (knownPublishedIds.has(resource.id) || busy) return;
    setError("");
    setSelected((currentSelection) => {
      const next = new Map(currentSelection);
      if (next.has(resource.id)) next.delete(resource.id);
      else next.set(resource.id, resource);
      return next;
    });
  };
  const publish = async () => {
    if (!selected.size || busy) return;
    setBusy(true);
    setError("");
    const result = await publishPublicFileBatch([...selected.keys()]);
    const remainingIds = new Set(result.remaining);
    setSelected(new Map([...selected].filter(([id]) => remainingIds.has(id))));
    setBusy(false);
    const published = result.published.length;
    const already = result.alreadyPublic.length;
    if (published || already)
      void queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
    if (result.remaining.length === 0) {
      if (published && already)
        toast.success(`Published ${published} items; ${already} already public`);
      else if (published) toast.success(`Published ${published} item${published === 1 ? "" : "s"}`);
      else if (already) toast.success(`${already} item${already === 1 ? "" : "s"} already public`);
      close();
    } else {
      if (result.failure) setError(errorMessage(result.failure.error));
      if (published || already)
        toast.success(
          `Published ${published} item${published === 1 ? "" : "s"}${already ? `; ${already} already public` : ""}`,
        );
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent className="grid-cols-1 overflow-x-hidden sm:max-w-lg!">
        <DialogHeader>
          <DialogTitle>Publish files & folders</DialogTitle>
          <DialogDescription>
            Choose files or folders from any workspace. Shared folders expose all current and future
            files and subfolders inside them through the read-only public REST API.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Go to parent directory"
            disabled={!current || busy}
            onClick={() => setStack((currentStack) => currentStack.slice(0, -1))}
          >
            <ArrowLeft />
          </Button>
          <p className="min-w-0 flex-1 truncate text-xs font-medium" title={currentPath}>
            {currentPath}
          </p>
          {stack.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setStack([])}
            >
              Spaces
            </Button>
          )}
        </div>
        {!current ? (
          <QueryNotice
            pending={roots.isPending}
            error={roots.error}
            retry={() => void roots.refetch()}
          >
            <SpaceChooser
              roots={roots.data ?? []}
              onChoose={(root) => setStack([{ id: root.id, name: root.name }])}
            />
          </QueryNotice>
        ) : (
          <div className="flex max-h-80 min-w-0 flex-col gap-1 overflow-y-auto rounded-lg border p-2">
            <QueryNotice
              pending={catalog.isPending}
              error={catalog.error}
              retry={() => void catalog.refetch()}
            >
              {directories.map((directory) => {
                const already = knownPublishedIds.has(directory.id);
                const checked = already || selected.has(directory.id);
                return (
                  <div
                    key={directory.id}
                    className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/50"
                  >
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={checked}
                      disabled={already || busy}
                      aria-label={`Select folder ${directory.name}`}
                      onChange={() => toggle(directory)}
                    />
                    <button
                      type="button"
                      disabled={busy}
                      className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left"
                      onClick={() =>
                        setStack((s) => [...s, { id: directory.id, name: directory.name }])
                      }
                    >
                      <Folder className="size-4 shrink-0 text-folder" />
                      <span className="min-w-0 flex-1 truncate text-sm">{directory.name}</span>
                      {already && <Badge variant="accent">Published</Badge>}
                      {!already && selected.has(directory.id) && (
                        <Check className="size-4 shrink-0 text-primary" />
                      )}
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                  </div>
                );
              })}
              {files.map((file) => {
                const already = knownPublishedIds.has(file.id);
                const checked = already || selected.has(file.id);
                return (
                  <label
                    key={file.id}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50"
                  >
                    <input
                      type="checkbox"
                      className="size-4 accent-primary"
                      checked={checked}
                      disabled={already || busy}
                      aria-label={`Select ${file.name}`}
                      onChange={() => toggle(file)}
                    />
                    <File className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{file.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {formatBytes(file.size)} · {formatDate(file.modifiedAt)}
                      </span>
                    </span>
                    {already && <Badge variant="accent">Published</Badge>}
                    {!already && selected.has(file.id) && (
                      <Check className="size-4 shrink-0 text-primary" />
                    )}
                  </label>
                );
              })}
              {!directories.length && !files.length && (
                <p className="p-2 text-xs text-muted-foreground">This folder is empty.</p>
              )}
            </QueryNotice>
            {catalog.hasNextPage && (
              <More
                hasMore={catalog.hasNextPage}
                loading={catalog.isFetchingNextPage}
                onClick={() => void catalog.fetchNextPage()}
              />
            )}
          </div>
        )}
        {selected.size > 0 && (
          <div className="flex flex-wrap gap-2">
            {[...selected.values()].map((file) => (
              <Badge key={file.id} variant="outline" className="max-w-full gap-1">
                <span className="max-w-40 truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name} from selection`}
                  disabled={busy}
                  onClick={() => toggle(file)}
                >
                  ×
                </button>
              </Badge>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || !selected.size} onClick={() => void publish()}>
            {busy ? "Publishing…" : `Publish selected${selected.size ? ` (${selected.size})` : ""}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
