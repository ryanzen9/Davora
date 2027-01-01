import { useInlineDetails } from "@/hooks/use-workspace-layout";
import { useState, useRef, useMemo, useCallback, useEffect } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronsUpDown,
  Copy,
  Download,
  Eye,
  File,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Image,
  Info,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Share2,
  Trash2,
  Upload,
  X,
  MoveRight,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  BreadcrumbLink,
} from "@/components/ui/breadcrumb";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from "@/components/ui/alert-dialog";
import { Field, FieldGroup, FieldLabel, FieldDescription, FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
} from "@/components/ui/empty";
import {
  Sheet,
  SheetContent,
  SheetClose,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { useSession } from "@/lib/api/session";
import { errorMessage } from "@/lib/api/client";
import type { Category, Resource, Sort } from "@/lib/api/types";
import { formatBytes, formatDate } from "@/lib/format";
import {
  categoryOf,
  resourceKind,
  listFiles,
  listCategoryFiles,
  categoryCounts,
  getFile,
  createFolder,
  renameFile,
  moveOrCopyFile,
  deleteFile,
  uploadFiles,
  uploadErrorMessage,
  mutationErrorMessage,
  replaceFile,
  downloadFile,
  resourceQueryKey,
} from "./files-api";
import { DestinationPicker } from "./destination-picker";
import {
  UploadProgressDialog,
  applyUploadProgress,
  createUploadItems,
  progressPercent,
  skipWaitingUploads,
  stripFileNamePrefix,
  type UploadItem,
} from "./upload-progress";
import { PreviewDialog } from "./preview/PreviewDialog";
import { shouldIgnoreListSpaceShortcut } from "./preview/shortcuts";
import { ShareDialog } from "@/features/public/share-dialog";
import { cn } from "cn";
const categories: { id: Category; label: string; icon: LucideIcon }[] = [
  { id: "images", label: "Images", icon: Image },
  { id: "videos", label: "Videos", icon: Film },
  { id: "documents", label: "Documents", icon: FileText },
  { id: "other", label: "Other files", icon: Archive },
];
const itemIcon = (r: Resource): LucideIcon =>
  r.kind === "directory" ? Folder : (categories.find((c) => c.id === categoryOf(r))?.icon ?? File);
const typeName = (r: Resource) =>
  r.kind === "directory"
    ? "Folder"
    : r.name.includes(".")
      ? r.name.split(".").pop()!.toUpperCase()
      : "File";
type Action = {
  label: string;
  icon: LucideIcon;
  run: (trigger?: HTMLElement | null) => void;
  disabled?: boolean;
  destructive?: boolean;
};
function ActionMenus({
  actions,
  label,
  triggerId,
}: {
  actions: Action[];
  label: string;
  triggerId?: string;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          variant="ghost"
          size="icon"
          aria-label={`Actions for ${label}`}
          data-file-actions={triggerId}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-44"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <DropdownMenuGroup>
          {actions.map((a) => (
            <DropdownMenuItem
              key={a.label}
              disabled={a.disabled}
              variant={a.destructive ? "destructive" : "default"}
              onSelect={() => a.run(triggerRef.current)}
            >
              <a.icon />
              {a.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
export function FilesPage() {
  const { session } = useSession();
  const queryClient = useQueryClient();
  const search = useSearch({ from: "/files" }),
    navigate = useNavigate(),
    wide = useInlineDetails();
  const category = search.category ?? null;
  const sourceFolder = !search.folder || search.folder === "all" ? null : search.folder;
  const folderId = category ? null : sourceFolder;
  const [sort, setSort] = useState<Sort>("name"),
    [order, setOrder] = useState<"asc" | "desc">("asc");
  const pagingKey = JSON.stringify([folderId, category, sort, order]);
  const [paging, setPaging] = useState<{ key: string; cursors: (string | undefined)[] }>({
    key: pagingKey,
    cursors: [undefined],
  });
  const cursors = paging.key === pagingKey ? paging.cursors : [undefined];
  const cursor = cursors.at(-1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    id: string;
    files: Resource[];
    trigger: Element | null;
  } | null>(null);
  const listFocusRef = useRef<HTMLDivElement>(null);
  const [edit, setEdit] = useState<
    { kind: "new"; parentId: string } | { kind: "rename"; resource: Resource } | null
  >(null);
  const [name, setName] = useState(""),
    [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Resource | null>(null);
  const [relocate, setRelocate] = useState<{ resource: Resource; copy: boolean } | null>(null);
  const [destination, setDestination] = useState<Resource | null>(null);
  const [destinationName, setDestinationName] = useState("");
  const [replacement, setReplacement] = useState<{ resource: Resource; file: File | null } | null>(
    null,
  );
  const [sharing, setSharing] = useState<Resource | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadItems, setUploadItems] = useState<UploadItem[] | null>(null);
  const [replaceProgress, setReplaceProgress] = useState<{
    loaded: number;
    total: number;
  } | null>(null);
  const busyRef = useRef(false);
  const uploadRef = useRef<HTMLInputElement>(null);
  const query = useQuery({
    queryKey: [...resourceQueryKey(session.id), "list", folderId, category, cursor, sort, order],
    queryFn: ({ signal }) =>
      category
        ? listCategoryFiles(category, cursor, sort, order, signal)
        : listFiles(folderId, cursor, sort, order, signal),
  });
  const page = query.data;
  // TanStack Table data and column definitions must stay stable between renders.
  const countsQuery = useQuery({
    queryKey: [...resourceQueryKey(session.id), "category-counts"],
    queryFn: ({ signal }) => categoryCounts(signal),
  });
  const items = useMemo(() => page?.items ?? [], [page?.items]);
  const selectedRow = query.isError ? undefined : items.find((r) => r.id === selectedId);
  const openPreview = useCallback(
    (resource: Resource, trigger?: Element | null) => {
      if (resource.kind !== "file") return;
      const files = items.filter((item) => item.kind === "file");
      if (!files.some((item) => item.id === resource.id)) return;
      const active =
        trigger ?? (document.activeElement instanceof Element ? document.activeElement : null);
      setPreview({ id: resource.id, files, trigger: active });
    },
    [items],
  );
  const closePreview = useCallback(() => {
    const closing = preview;
    setPreview(null);
    requestAnimationFrame(() => {
      const trigger = closing?.trigger;
      if (
        trigger &&
        trigger.isConnected &&
        trigger instanceof HTMLElement &&
        trigger !== document.body
      ) {
        trigger.focus();
        return;
      }
      const byId = closing ? document.querySelector(`[data-file-name="${closing.id}"]`) : null;
      if (byId instanceof HTMLElement) {
        byId.focus();
        return;
      }
      const first = document.querySelector("[data-file-name]");
      if (first instanceof HTMLElement) {
        first.focus();
        return;
      }
      listFocusRef.current?.focus();
    });
  }, [preview]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== "Space" && event.key !== " ") return;
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey)
        return;
      if (preview || edit || deleting || relocate || replacement || sharing || uploadItems || busy)
        return;
      if (!selectedRow || selectedRow.kind !== "file") return;
      if (shouldIgnoreListSpaceShortcut(event.target)) return;
      event.preventDefault();
      openPreview(
        selectedRow,
        document.activeElement instanceof Element ? document.activeElement : null,
      );
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    busy,
    deleting,
    edit,
    openPreview,
    preview,
    relocate,
    replacement,
    selectedRow,
    sharing,
    uploadItems,
  ]);
  const detailQuery = useQuery({
    queryKey: [...resourceQueryKey(session.id), "detail", selectedRow?.id],
    queryFn: ({ signal }) => getFile(selectedRow!.id, signal),
    enabled: !!selectedRow,
  });
  const selected = selectedRow && detailQuery.isSuccess ? detailQuery.data : null;
  const location = page?.directory;
  const unavailable = !!folderId && query.isSuccess && !location;
  const editable = !category && location?.permission === "write" && !query.isError && !busy;
  const go = useCallback(
    (folder: string | null, cat?: Category) => {
      setSelectedId(null);
      void navigate({ to: "/files", search: { folder: folder ?? "all", category: cat } });
    },
    [navigate],
  );
  const refresh = async () => {
    setPaging({ key: pagingKey, cursors: [undefined] });
    await queryClient.invalidateQueries({ queryKey: ["session", session.id] });
  };
  const mutate = async (
    fn: () => Promise<void>,
    message?: string,
    formatError?: (error: unknown) => string,
  ) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
      if (message) toast.success(message);
      return true;
    } catch (e) {
      const detail = mutationErrorMessage(e, formatError);
      setError(detail);
      toast.error(detail);
      return false;
    } finally {
      try {
        await refresh();
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const writable = useCallback(
    (r: Resource) => r.permission === "write" && r.parentId !== null,
    [],
  );
  const canShare = useCallback(
    (r: Resource) => session.capabilities.managePublic && r.parentId !== null,
    [session.capabilities.managePublic],
  );
  const actions = useCallback(
    (r: Resource): Action[] => [
      ...(r.kind === "directory"
        ? [{ label: "Open folder", icon: FolderOpen, run: () => go(r.id) }]
        : []),
      ...(category && r.parentId !== null
        ? [{ label: "Open containing folder", icon: FolderOpen, run: () => go(r.parentId) }]
        : []),
      { label: "Details", icon: Info, run: () => setSelectedId(r.id) },
      ...(canShare(r)
        ? [
            {
              label: r.publicShareId ? "Public share" : "Share",
              icon: r.publicShareId ? Globe : Share2,
              disabled: busy,
              run: () => setSharing(r),
            },
          ]
        : []),
      ...(r.kind === "file"
        ? [
            {
              label: "Preview",
              icon: Eye,
              run: (trigger?: HTMLElement | null) => openPreview(r, trigger ?? null),
            },
            { label: "Download", icon: Download, run: () => downloadFile(r) },
            {
              label: "Replace file…",
              icon: Upload,
              disabled: !writable(r) || busy,
              run: () => {
                setError("");
                setReplaceProgress(null);
                setReplacement({ resource: r, file: null });
              },
            },
          ]
        : []),
      {
        label: "Rename",
        icon: Pencil,
        disabled: !writable(r) || busy,
        run: () => {
          setName(r.name);
          setError("");
          setEdit({ kind: "rename", resource: r });
        },
      },
      {
        label: "Move to…",
        icon: MoveRight,
        disabled: !writable(r) || busy,
        run: () => {
          setError("");
          setDestination(null);
          setDestinationName(r.name);
          setRelocate({ resource: r, copy: false });
        },
      },
      {
        label: "Copy to…",
        icon: Copy,
        disabled: r.parentId === null || busy,
        run: () => {
          setError("");
          setDestination(null);
          setDestinationName(r.name);
          setRelocate({ resource: r, copy: true });
        },
      },
      {
        label: "Delete",
        icon: Trash2,
        destructive: true,
        disabled: !writable(r) || busy,
        run: () => {
          setError("");
          setDeleting(r);
        },
      },
    ],
    [busy, canShare, category, go, openPreview, writable],
  );
  const columns = useMemo<ColumnDef<Resource>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        cell: ({ row }) => {
          const r = row.original,
            Icon = itemIcon(r);
          return (
            <button
              type="button"
              data-file-name={r.id}
              title={r.path}
              className="flex w-full min-w-0 items-center gap-3 text-left"
            >
              <span
                data-kind={resourceKind(r)}
                className="grid size-8 shrink-0 place-items-center rounded-lg"
              >
                <Icon className="size-4" />
              </span>
              <span className="min-w-0 flex flex-col gap-0.5">
                <span className="truncate group-data-[state=selected]/row:font-medium">
                  {r.name}
                </span>
                {category && (
                  <span className="truncate text-xs text-muted-foreground">{r.path}</span>
                )}
              </span>
            </button>
          );
        },
      },
      {
        id: "type",
        header: "Type",
        cell: ({ row }) => <span className="text-muted-foreground">{typeName(row.original)}</span>,
      },
      {
        id: "size",
        header: "Size",
        cell: ({ row }) => (
          <span className="text-muted-foreground tabular-nums">
            {row.original.kind === "directory" ? "—" : formatBytes(row.original.size)}
          </span>
        ),
      },
      {
        id: "modified",
        header: "Modified",
        cell: ({ row }) => (
          <span className="text-muted-foreground whitespace-nowrap">
            {formatDate(row.original.modifiedAt)}
          </span>
        ),
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-0.5">
            {canShare(row.original) && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={
                  row.original.publicShareId
                    ? `Manage public share for ${row.original.name}`
                    : `Share ${row.original.name}`
                }
                title={row.original.publicShareId ? "Manage public share" : "Share publicly"}
                data-file-share={row.original.id}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation();
                  setSharing(row.original);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
              >
                {row.original.publicShareId ? <Globe className="text-primary" /> : <Share2 />}
              </Button>
            )}
            <ActionMenus
              actions={actions(row.original)}
              label={row.original.name}
              triggerId={row.original.id}
            />
          </div>
        ),
      },
    ],
    [category, actions, busy, canShare],
  );
  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: true,
    autoResetPageIndex: false,
    getRowId: (r) => r.id,
  });
  const detail = selected ? (
    <ResourceDetails resource={selected} actions={actions(selected)} wide={wide} />
  ) : (
    selectedRow && (
      <div className="py-4">
        {detailQuery.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(detailQuery.error)}
          </p>
        ) : (
          <Skeleton className="h-40" />
        )}
      </div>
    )
  );
  return (
    <section className="@container/workspace flex flex-col gap-5 min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Files</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {unavailable
              ? "Choose another folder to continue."
              : category
                ? "Showing matches across all accessible folders."
                : !folderId
                  ? "Open a writable folder to upload files or create a folder."
                  : location?.permission === "read"
                    ? "You can view and download files in this read-only folder."
                    : "Manage files and folders in this directory."}
          </p>
        </div>
        <Button disabled={!editable} onClick={() => uploadRef.current?.click()} size="lg">
          <Upload data-icon="inline-start" />
          Upload files
        </Button>
        <input
          ref={uploadRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (!folderId || !files.length || !editable) return;
            setUploadItems(createUploadItems(files));
            void mutate(async () => {
              const result = await uploadFiles(folderId, files, {
                onFileError: (_file, message) => toast.error(message),
                onFileProgress: (event) =>
                  setUploadItems((items) => (items ? applyUploadProgress(items, event) : items)),
              }).finally(() =>
                setUploadItems((items) => (items ? skipWaitingUploads(items) : items)),
              );
              if (result.uploaded)
                toast.success(
                  `Uploaded ${result.uploaded} of ${files.length} file${files.length === 1 ? "" : "s"}`,
                );
            });
          }}
        />
      </div>
      <div
        className="grid grid-cols-2 gap-3 @min-[46rem]/workspace:grid-cols-4"
        aria-label="File categories across all accessible folders"
      >
        {categories.map((c) => (
          <button
            key={c.id}
            aria-pressed={category === c.id}
            disabled={busy}
            title="Browse all files you can access in this category"
            className="min-w-0 text-left rounded-xl focus-visible:outline"
            onClick={() => go(sourceFolder, category === c.id ? undefined : c.id)}
          >
            <Card
              className={cn(
                "category-tile h-full flex-row items-center gap-3 px-3 py-4 sm:px-4",
                category === c.id ? "ring-2 ring-primary bg-accent" : "hover:bg-accent/50",
              )}
            >
              <span
                data-kind={c.id}
                className="grid size-8 shrink-0 place-items-center rounded-lg sm:size-10"
              >
                <c.icon className="size-5" />
              </span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">{c.label}</span>
                <span className="text-xs text-muted-foreground">
                  {countsQuery.isSuccess
                    ? `${countsQuery.data[c.id]} ${countsQuery.data[c.id] === 1 ? "file" : "files"}`
                    : countsQuery.isPending
                      ? "Loading…"
                      : "Count unavailable"}
                </span>
              </span>
              <ArrowRight className="ml-auto hidden size-4 text-muted-foreground @min-[52rem]/workspace:block" />
            </Card>
          </button>
        ))}
      </div>
      <div
        className={cn(
          "grid gap-4 min-w-0 items-start",
          wide && selectedRow
            ? "grid-cols-[minmax(0,1fr)_clamp(16rem,32cqi,20rem)]"
            : "grid-cols-1",
        )}
      >
        <Card
          ref={listFocusRef}
          tabIndex={-1}
          className="workspace-panel @container/list min-w-0 gap-3"
        >
          <CardHeader className="gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>
                  {category
                    ? categories.find((c) => c.id === category)?.label
                    : (location?.name ??
                      (unavailable ? "Unavailable directory" : "All directories"))}
                </CardTitle>
                <CardDescription>
                  {category
                    ? "Across all accessible folders"
                    : location?.permission === "read"
                      ? "Read-only folder"
                      : "Directory contents"}
                </CardDescription>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Back"
                  disabled={busy || !window.history.state?.__TSR_index}
                  onClick={() => history.back()}
                >
                  <ArrowLeft />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Forward"
                  disabled={busy}
                  onClick={() => history.forward()}
                >
                  <ArrowRight />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Refresh"
                  disabled={busy || query.isFetching}
                  onClick={() => void refresh()}
                >
                  <RefreshCw />
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Breadcrumb>
                <BreadcrumbList>
                  <BreadcrumbItem>
                    <BreadcrumbLink asChild>
                      <Link
                        to="/files"
                        search={{ folder: "all" }}
                        onClick={() => setSelectedId(null)}
                      >
                        All directories
                      </Link>
                    </BreadcrumbLink>
                  </BreadcrumbItem>
                  {category ? (
                    <>
                      <BreadcrumbSeparator />
                      <BreadcrumbItem>
                        <BreadcrumbPage>
                          {categories.find((c) => c.id === category)?.label}
                        </BreadcrumbPage>
                      </BreadcrumbItem>
                    </>
                  ) : (
                    (page?.breadcrumbs ?? []).map((b, i, arr) => (
                      <span key={b.id} className="contents">
                        <BreadcrumbSeparator />
                        <BreadcrumbItem>
                          {i === arr.length - 1 ? (
                            <BreadcrumbPage>{b.name}</BreadcrumbPage>
                          ) : (
                            <BreadcrumbLink asChild>
                              <Link
                                to="/files"
                                search={{ folder: b.id }}
                                onClick={() => setSelectedId(null)}
                              >
                                {b.name}
                              </Link>
                            </BreadcrumbLink>
                          )}
                        </BreadcrumbItem>
                      </span>
                    ))
                  )}
                </BreadcrumbList>
              </Breadcrumb>
              <div className="flex items-center gap-2">
                {category ? (
                  <Button variant="outline" disabled={busy} onClick={() => go(sourceFolder)}>
                    <X data-icon="inline-start" />
                    Clear filter
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    disabled={!editable}
                    onClick={() => {
                      setName("");
                      setError("");
                      if (folderId) setEdit({ kind: "new", parentId: folderId });
                    }}
                  >
                    <FolderPlus data-icon="inline-start" />
                    New folder
                  </Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="outline"
                      aria-label="Sort files"
                      title={`Sorted by ${sort === "modifiedAt" ? "modified date" : sort}, ${order === "asc" ? "ascending" : "descending"}`}
                      disabled={busy}
                    >
                      <ChevronsUpDown data-icon="inline-start" />
                      <span className="hidden sm:inline">
                        {sort === "modifiedAt" ? "Modified" : sort === "size" ? "Size" : "Name"}{" "}
                        {order === "asc" ? "↑" : "↓"}
                      </span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuGroup>
                      {(["name", "size", "modifiedAt"] as Sort[]).map((s) => (
                        <DropdownMenuItem
                          key={s}
                          onSelect={() => {
                            setSelectedId(null);
                            setOrder(sort === s && order === "asc" ? "desc" : "asc");
                            setSort(s);
                          }}
                        >
                          {s === "modifiedAt" ? "Modified" : s === "name" ? "Name" : "Size"}
                          {sort === s && (
                            <ArrowDown
                              className={cn("ml-auto", order === "asc" ? "rotate-180" : "")}
                            />
                          )}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          </CardHeader>
          <CardContent className="px-0 min-h-80">
            {query.isPending ? (
              <div className="flex flex-col gap-3 px-4" aria-label="Loading files">
                {Array.from({ length: 6 }, (_, i) => (
                  <Skeleton key={i} className="h-10 w-full" />
                ))}
              </div>
            ) : query.isError ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Unable to load files</EmptyTitle>
                  <EmptyDescription>{errorMessage(query.error)}</EmptyDescription>
                </EmptyHeader>
                <Button onClick={() => void refresh()}>Retry</Button>
              </Empty>
            ) : unavailable ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Folder unavailable</EmptyTitle>
                  <EmptyDescription>
                    This folder does not exist or you do not have access.
                  </EmptyDescription>
                </EmptyHeader>
                <Button onClick={() => go(null)}>All directories</Button>
              </Empty>
            ) : !items.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <FolderOpen />
                  </EmptyMedia>
                  <EmptyTitle>{category ? "No matching files" : "This folder is empty"}</EmptyTitle>
                  <EmptyDescription>
                    {category
                      ? "Choose another category or return to all directories."
                      : editable
                        ? "Upload a file or create a folder to get started."
                        : "No items are available here."}
                  </EmptyDescription>
                </EmptyHeader>
                {editable && !category && (
                  <Button
                    onClick={() => {
                      setName("");
                      setError("");
                      if (folderId) setEdit({ kind: "new", parentId: folderId });
                    }}
                  >
                    New folder
                  </Button>
                )}
              </Empty>
            ) : (
              <Table className="@min-[36rem]/list:min-w-[570px]">
                <TableHeader>
                  {table.getHeaderGroups().map((g) => (
                    <TableRow key={g.id}>
                      {g.headers.map((h, i) => (
                        <TableHead
                          key={h.id}
                          className={cn(
                            "h-10 px-2 @min-[28rem]/list:px-4",
                            (i === 1 || i === 3) && "hidden @min-[36rem]/list:table-cell",
                            i === 2 && "hidden @min-[22rem]/list:table-cell",
                            i === 0 ? "w-[46%]" : "",
                          )}
                        >
                          {flexRender(h.column.columnDef.header, h.getContext())}
                        </TableHead>
                      ))}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {table.getRowModel().rows.map((row) => (
                    <ContextMenu key={row.id}>
                      <ContextMenuTrigger asChild>
                        <TableRow
                          data-state={selectedId === row.id ? "selected" : undefined}
                          onClick={(event) => {
                            if (row.original.kind === "directory") go(row.id);
                            else
                              openPreview(
                                row.original,
                                event.currentTarget.querySelector<HTMLButtonElement>(
                                  "[data-file-name]",
                                ),
                              );
                          }}
                          className="group/row cursor-pointer h-14"
                        >
                          {row.getVisibleCells().map((cell, i) => (
                            <TableCell
                              key={cell.id}
                              className={cn(
                                "px-2 @min-[28rem]/list:px-4 py-0",
                                (i === 1 || i === 3) && "hidden @min-[36rem]/list:table-cell",
                                i === 2 && "hidden @min-[22rem]/list:table-cell",
                                i === 0 ? "max-w-[150px] sm:max-w-[280px]" : "",
                              )}
                            >
                              {flexRender(cell.column.columnDef.cell, cell.getContext())}
                            </TableCell>
                          ))}
                        </TableRow>
                      </ContextMenuTrigger>
                      <ContextMenuContent
                        onClick={(e) => e.stopPropagation()}
                        onDoubleClick={(e) => e.stopPropagation()}
                      >
                        <ContextMenuGroup>
                          {actions(row.original).map((a) => (
                            <ContextMenuItem
                              key={a.label}
                              disabled={a.disabled}
                              variant={a.destructive ? "destructive" : "default"}
                              onSelect={() => a.run(null)}
                            >
                              <a.icon />
                              {a.label}
                            </ContextMenuItem>
                          ))}
                        </ContextMenuGroup>
                      </ContextMenuContent>
                    </ContextMenu>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-4 text-xs text-muted-foreground"
            hidden={unavailable || query.isError || query.isPending}
          >
            <span>
              {items.length}
              {items.length === 1 ? " item on this page" : " items on this page"}
              {location?.permission === "read" ? " · Read only" : ""}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={cursors.length === 1 || query.isFetching || busy}
                onClick={() => {
                  setSelectedId(null);
                  setPaging({ key: pagingKey, cursors: cursors.slice(0, -1) });
                }}
              >
                Previous
              </Button>
              <span>Page {cursors.length}</span>
              <Button
                variant="outline"
                size="sm"
                disabled={!page?.nextCursor || query.isFetching || busy}
                onClick={() => {
                  setSelectedId(null);
                  setPaging({ key: pagingKey, cursors: [...cursors, page!.nextCursor!] });
                }}
              >
                Next
              </Button>
            </div>
          </div>
        </Card>
        {wide && detail && (
          <Card className="workspace-panel sticky top-4 min-w-0">
            <CardHeader>
              <div className="flex items-center justify-between">
                <CardTitle>Details</CardTitle>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Close details"
                  onClick={() => setSelectedId(null)}
                >
                  <X />
                </Button>
              </div>
            </CardHeader>
            <CardContent>{detail}</CardContent>
          </Card>
        )}
      </div>
      {!wide && (
        <Sheet
          open={!!selectedRow}
          onOpenChange={(v) => {
            if (!v) setSelectedId(null);
          }}
        >
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className="max-h-[85dvh] gap-0 rounded-t-2xl px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
          >
            <SheetHeader className="shrink-0 flex-row items-center justify-between px-0 py-2">
              <SheetTitle className="font-semibold">Details</SheetTitle>
              <SheetClose asChild>
                <Button variant="ghost" size="icon" aria-label="Close details">
                  <X />
                </Button>
              </SheetClose>
              <SheetDescription className="sr-only">{selectedRow?.name}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 overflow-y-auto overscroll-contain">{detail}</div>
          </SheetContent>
        </Sheet>
      )}
      <Dialog
        open={!!edit}
        onOpenChange={(v) => {
          if (!v && !busy) setEdit(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{edit?.kind === "new" ? "New folder" : "Rename item"}</DialogTitle>
            <DialogDescription>
              {edit?.kind === "new"
                ? "Create a folder in this directory."
                : "Rename this item without replacing an existing item."}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!edit) return;
              const action = edit;
              void mutate(
                () =>
                  action.kind === "new"
                    ? createFolder(action.parentId, name.trim())
                    : renameFile(action.resource, name.trim()),
                action.kind === "new" ? "Folder created" : "Name updated",
              ).then((ok) => {
                if (ok) setEdit(null);
              });
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="file-name">Name</FieldLabel>
                <Input
                  id="file-name"
                  autoFocus
                  required
                  value={name}
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                />
                {error && (
                  <FieldError className="min-w-0 [overflow-wrap:anywhere]">{error}</FieldError>
                )}
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button variant="outline" type="button" disabled={busy} onClick={() => setEdit(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "Saving…" : edit?.kind === "new" ? "Create folder" : "Save name"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={!!deleting}
        onOpenChange={(v) => {
          if (!v && !busy) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the item and any descendants. It cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="min-w-0 text-sm text-destructive [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                if (deleting) {
                  void mutate(() => deleteFile(deleting), "Item deleted").then((ok) => {
                    if (ok) {
                      setDeleting(null);
                      setSelectedId(null);
                    }
                  });
                }
              }}
            >
              {busy ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog
        open={!!relocate}
        onOpenChange={(v) => {
          if (!v && !busy) setRelocate(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {relocate?.copy ? "Copy" : "Move"} {relocate?.resource.name}
            </DialogTitle>
            <DialogDescription>
              Browse writable folders. The server checks that the source and destination are in the
              same user space. Existing items will not be overwritten.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!relocate || !destination) return;
              const action = relocate;
              void mutate(
                () =>
                  moveOrCopyFile(
                    action.resource,
                    destination.id,
                    destinationName.trim(),
                    action.copy,
                  ),
                action.copy ? "Item copied" : "Item moved",
              ).then((ok) => {
                if (ok) {
                  setRelocate(null);
                  setSelectedId(null);
                }
              });
            }}
          >
            {relocate && (
              <DestinationPicker
                key={relocate.resource.id}
                sessionId={session.id}
                source={relocate.resource}
                chosen={destination}
                onChoose={setDestination}
                disabled={busy}
              />
            )}
            <Field>
              <FieldLabel htmlFor="destination-name">Name at destination</FieldLabel>
              <Input
                id="destination-name"
                required
                value={destinationName}
                onChange={(e) => setDestinationName(e.target.value)}
                disabled={busy}
              />
              {destination && (
                <FieldDescription className="min-w-0 [overflow-wrap:anywhere]">
                  Selected: {destination.path} ({destination.name})
                </FieldDescription>
              )}
              {error && (
                <FieldError className="min-w-0 [overflow-wrap:anywhere]">{error}</FieldError>
              )}
            </Field>
            <DialogFooter>
              <Button
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => setRelocate(null)}
              >
                Cancel
              </Button>
              <Button
                disabled={
                  !destination ||
                  !destinationName.trim() ||
                  busy ||
                  !!(
                    relocate &&
                    destination.id === relocate.resource.parentId &&
                    destinationName.trim() === relocate.resource.name
                  )
                }
                type="submit"
              >
                {relocate?.copy ? "Copy here" : "Move here"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!replacement}
        onOpenChange={(v) => {
          if (!v && !busy) setReplacement(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Replace {replacement?.resource.name}?</DialogTitle>
            <DialogDescription>
              Choose a new local file. This replaces the selected file's content only, using its
              current displayed version.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!replacement?.file) return;
              const { resource, file } = replacement;
              setReplaceProgress({ loaded: 0, total: file.size });
              void mutate(
                () =>
                  replaceFile(resource, file, undefined, (progress) =>
                    setReplaceProgress(progress),
                  ),
                "File content replaced",
                (error) => uploadErrorMessage(error, resource.name, "replace"),
              ).then((ok) => {
                setReplaceProgress(null);
                if (ok) setReplacement(null);
              });
            }}
          >
            <Field>
              <FieldLabel htmlFor="replace-file">New file content</FieldLabel>
              <Input
                type="file"
                id="replace-file"
                required
                disabled={busy}
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  setError("");
                  setReplaceProgress(null);
                  setReplacement((current) => (current ? { ...current, file } : null));
                }}
              />
              {busy && replacement?.file && replaceProgress && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>
                      {replaceProgress.total > 0 && replaceProgress.loaded >= replaceProgress.total
                        ? "Processing…"
                        : "Uploading…"}
                    </span>
                    <span className="tabular-nums">
                      {progressPercent(replaceProgress.loaded, replaceProgress.total)}%
                    </span>
                  </div>
                  <Progress
                    value={progressPercent(replaceProgress.loaded, replaceProgress.total)}
                    aria-label={`Replace progress for ${replacement.file.name}`}
                  />
                </div>
              )}
              {error && (
                <FieldError className="min-w-0 [overflow-wrap:anywhere]">
                  {stripFileNamePrefix(error, replacement?.resource.name)}
                </FieldError>
              )}
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => setReplacement(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={!replacement?.file || busy}>
                {busy ? "Replacing…" : "Replace file"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <UploadProgressDialog
        items={uploadItems}
        busy={busy}
        onClose={() => {
          if (!busy) setUploadItems(null);
        }}
      />
      {sharing && (
        <ShareDialog
          key={sharing.id}
          resource={sharing}
          onClose={() => setSharing(null)}
          onChanged={() =>
            void queryClient.invalidateQueries({ queryKey: ["session", session.id] })
          }
        />
      )}
      {preview && (
        <PreviewDialog initialId={preview.id} files={preview.files} onClose={closePreview} />
      )}
    </section>
  );
}
function ResourceDetails({
  resource: r,
  actions,
  wide,
}: {
  resource: Resource;
  actions: Action[];
  wide: boolean;
}) {
  const Icon = itemIcon(r);
  const shortcuts = wide
    ? [
        "Preview",
        "Download",
        "Share",
        "Public share",
        "Rename",
        "Open folder",
        "Open containing folder",
      ]
    : r.kind === "file"
      ? ["Preview", "Download"]
      : ["Open folder", "Rename"];
  const metadataRows = [
    ["Location", r.path],
    ["Size", r.kind === "directory" ? "—" : formatBytes(r.size)],
    ["Created", formatDate(r.createdAt)],
    ["Modified", formatDate(r.modifiedAt)],
    ...(r.publicShareId !== undefined
      ? [["Public API", r.publicShareId ? "Published" : "Private"]]
      : []),
  ];
  return (
    <div className="flex flex-col gap-4 md:gap-5">
      <div className="flex items-center gap-3">
        <div
          data-kind={resourceKind(r)}
          className="grid size-12 shrink-0 place-items-center rounded-xl md:size-14"
        >
          <Icon className="size-6 md:size-7" />
        </div>
        <div className="min-w-0">
          <p className="font-semibold [overflow-wrap:anywhere]">{r.name}</p>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="[overflow-wrap:anywhere]">{typeName(r)}</span>
            <Badge variant="secondary" className="font-normal">
              {r.permission === "write" ? "Read & write" : "Read only"}
            </Badge>
          </div>
        </div>
      </div>
      <dl className="flex flex-col gap-3 text-sm tabular-nums max-md:border-y max-md:py-4 md:gap-4">
        {metadataRows.map(([key, value]) => (
          <div
            key={key}
            className="grid grid-cols-[5rem_minmax(0,1fr)] gap-3 max-md:items-baseline md:flex md:flex-col md:gap-1"
          >
            <dt className="text-xs text-muted-foreground">{key}</dt>
            <dd className="min-w-0 [overflow-wrap:anywhere] max-md:text-right">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex gap-2 md:flex-wrap">
        {actions
          .filter((a) => shortcuts.includes(a.label))
          .map((a) => (
            <Button
              key={a.label}
              className="max-md:flex-1 max-[23rem]:[&_svg]:hidden"
              variant="outline"
              disabled={a.disabled}
              onClick={() => a.run(null)}
            >
              <a.icon data-icon="inline-start" />
              {a.label}
            </Button>
          ))}
        <ActionMenus actions={actions} label={r.name} triggerId={r.id} />
      </div>
    </div>
  );
}
