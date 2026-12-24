import { useState, useEffect, useRef } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronsUpDown,
  Copy,
  Download,
  File,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  Image,
  Info,
  MoreHorizontal,
  Pencil,
  RefreshCw,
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
import { Field, FieldGroup, FieldLabel, FieldDescription } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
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
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { useMock } from "@/lib/api/mock-context";
import {
  addResource,
  ancestors,
  categoryOf,
  formatBytes,
  formatDate,
  listResources,
  relocateResource,
  removeResource,
  renameResource,
  visible,
  type Category,
  type Resource,
  type Sort,
} from "@/lib/api/mock";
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
  run: () => void;
  disabled?: boolean;
  destructive?: boolean;
};
function ActionMenus({ actions, label }: { actions: Action[]; label: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Actions for ${label}`}
          onClick={(e) => e.stopPropagation()}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuGroup>
          {actions.map((a) => (
            <DropdownMenuItem
              key={a.label}
              disabled={a.disabled}
              variant={a.destructive ? "destructive" : "default"}
              onSelect={a.run}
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
function useWide() {
  const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1200px)").matches);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1200px)");
    const fn = () => setWide(m.matches);
    m.addEventListener("change", fn);
    return () => m.removeEventListener("change", fn);
  }, []);
  return wide;
}

export function FilesPage() {
  const { state, revision, session, update } = useMock();
  const search = useSearch({ from: "/files" }),
    navigate = useNavigate(),
    wide = useWide();
  const folderId = search.folder === "all" ? null : (search.folder ?? `r-${session.username}`);
  const category = search.category ?? null;
  const [sort, setSort] = useState<Sort>("name"),
    [order, setOrder] = useState<"asc" | "desc">("asc");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ kind: "new" | "rename"; resource?: Resource } | null>(null);
  const [name, setName] = useState(""),
    [error, setError] = useState("");
  const [deleting, setDeleting] = useState<Resource | null>(null);
  const [relocate, setRelocate] = useState<{ resource: Resource; copy: boolean } | null>(null);
  const [destination, setDestination] = useState("");
  const uploadRef = useRef<HTMLInputElement>(null);
  const query = useQuery({
    queryKey: ["resources", session.id, revision, folderId, category, sort, order],
    queryFn: async () => listResources(state, session, folderId, category, sort, order),
  });
  const page = query.data;
  const selected = page?.items.find((r) => r.id === selectedId) ?? null;
  const location = page?.directory;
  const editable = !category && location?.permission === "write";
  const go = (folder: string | null, cat?: Category) => {
    setSelectedId(null);
    void navigate({ to: "/files", search: { folder: folder ?? "all", category: cat } });
  };
  const navigateFolder = (r: Resource) => {
    if (r.kind === "directory") go(r.id);
    else setSelectedId(r.id);
  };
  const mutate = (fn: () => ReturnType<typeof addResource>, message: string) => {
    try {
      update(fn());
      toast.success(message);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    }
  };
  const writable = (r: Resource) => r.permission === "write" && r.parentId !== null;
  const actions = (r: Resource): Action[] => [
    ...(r.kind === "directory"
      ? [{ label: "Open folder", icon: FolderOpen, run: () => navigateFolder(r) }]
      : []),
    { label: "Details", icon: Info, run: () => setSelectedId(r.id) },
    ...(r.kind === "file"
      ? [
          {
            label: "Download (mock)",
            icon: Download,
            run: () => toast.info("No binary content is stored in this mock preview."),
          },
        ]
      : []),
    {
      label: "Rename",
      icon: Pencil,
      disabled: !writable(r),
      run: () => {
        setSelectedId(r.id);
        setName(r.name);
        setError("");
        setEdit({ kind: "rename", resource: r });
      },
    },
    {
      label: "Move to…",
      icon: MoveRight,
      disabled: !writable(r),
      run: () => {
        setError("");
        setDestination("");
        setRelocate({ resource: r, copy: false });
      },
    },
    {
      label: "Copy to…",
      icon: Copy,
      disabled: r.parentId === null,
      run: () => {
        setError("");
        setDestination("");
        setRelocate({ resource: r, copy: true });
      },
    },
    {
      label: "Delete",
      icon: Trash2,
      destructive: true,
      disabled: !writable(r),
      run: () => setDeleting(r),
    },
  ];
  const columns: ColumnDef<Resource>[] = [
    {
      id: "name",
      header: "Name",
      cell: ({ row }) => {
        const r = row.original,
          Icon = itemIcon(r);
        return (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              navigateFolder(r);
            }}
            className="flex w-full min-w-0 items-center gap-3 text-left"
          >
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-foreground">
              <Icon className="size-4" />
            </span>
            <span className="min-w-0 flex flex-col gap-0.5">
              <span className="truncate font-medium">{r.name}</span>
              {category && <span className="truncate text-xs text-muted-foreground">{r.path}</span>}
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
        <div className="flex justify-end">
          <ActionMenus actions={actions(row.original)} label={row.original.name} />
        </div>
      ),
    },
  ];
  const table = useReactTable({
    data: page?.items ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r) => r.id,
  });
  const counts = categories.map((c) => listResources(state, session, null, c.id).items.length);
  const destinations = relocate
    ? state.resources.filter(
        (r) =>
          r.kind === "directory" &&
          visible(state, session, r)?.permission === "write" &&
          ancestors(state, r.id)[0]?.id === ancestors(state, relocate.resource.id)[0]?.id &&
          !ancestors(state, r.id).some((a) => a.id === relocate.resource.id) &&
          r.id !== state.resources.find((x) => x.id === relocate.resource.id)?.parentId,
      )
    : [];
  const detail = selected && (
    <ResourceDetails
      resource={selected}
      onClose={() => setSelectedId(null)}
      actions={actions(selected)}
    />
  );
  return (
    <section className="flex flex-col gap-6 min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Files</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Browse your workspace, organize files and access shared folders.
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
            let next = state;
            let done = 0;
            if (folderId)
              for (const f of Array.from(e.target.files ?? [])) {
                try {
                  next = addResource(next, session, folderId, f.name, {
                    size: f.size,
                    type: f.type,
                  });
                  done++;
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : String(err));
                }
              }
            if (done) {
              update(next);
              toast.success(`${done} mock file${done > 1 ? "s" : ""} added`);
            }
            e.target.value = "";
          }}
        />
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4" aria-label="File categories">
        {categories.map((c, i) => (
          <button
            key={c.id}
            aria-pressed={category === c.id}
            className="min-w-0 text-left rounded-2xl focus-visible:outline"
            onClick={() => (category === c.id ? go(folderId) : go(null, c.id))}
          >
            <Card
              className={cn(
                "workspace-panel category-tile h-full",
                category === c.id ? "ring-2 ring-foreground" : "hover:bg-accent/50",
              )}
            >
              <CardHeader>
                <div className="flex items-center justify-between">
                  <span className="grid size-10 place-items-center rounded-xl bg-muted">
                    <c.icon className="size-5" />
                  </span>
                  <ArrowRight className="size-4 text-muted-foreground" />
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-1">
                <span className="text-sm font-medium">{c.label}</span>
                <span className="text-xs text-muted-foreground">
                  {counts[i]} {counts[i] === 1 ? "file" : "files"}
                </span>
              </CardContent>
            </Card>
          </button>
        ))}
      </div>
      <div
        className={cn(
          "grid gap-4 min-w-0 items-start",
          wide && selected ? "grid-cols-[minmax(0,1fr)_20rem]" : "grid-cols-1",
        )}
      >
        <Card className="workspace-panel min-w-0 gap-3">
          <CardHeader className="gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-lg">
                  {category
                    ? categories.find((c) => c.id === category)?.label
                    : (location?.name ?? "All directories")}
                </CardTitle>
                <CardDescription>
                  {category
                    ? "Across authorized folders · mock classification"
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
                  disabled={!window.history.state?.__TSR_index}
                  onClick={() => history.back()}
                >
                  <ArrowLeft />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Forward"
                  onClick={() => history.forward()}
                >
                  <ArrowRight />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Refresh"
                  onClick={() => void query.refetch()}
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
                <Button
                  variant="outline"
                  disabled={!editable}
                  onClick={() => {
                    setName("");
                    setError("");
                    setEdit({ kind: "new" });
                  }}
                >
                  <FolderPlus data-icon="inline-start" />
                  New folder
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" aria-label="Sort files">
                      <ChevronsUpDown data-icon="inline-start" />
                      <span className="hidden sm:inline">Sort</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuGroup>
                      {(["name", "size", "modifiedAt"] as Sort[]).map((s) => (
                        <DropdownMenuItem
                          key={s}
                          onSelect={() => {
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
                  <EmptyDescription>Try refreshing this directory.</EmptyDescription>
                </EmptyHeader>
                <Button onClick={() => void query.refetch()}>Retry</Button>
              </Empty>
            ) : folderId && !category && !location ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>Folder unavailable</EmptyTitle>
                  <EmptyDescription>
                    This folder does not exist or you do not have access.
                  </EmptyDescription>
                </EmptyHeader>
                <Button onClick={() => go(null)}>All directories</Button>
              </Empty>
            ) : !page?.items.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <FolderOpen />
                  </EmptyMedia>
                  <EmptyTitle>
                    {category ? "No files in this category" : "This folder is empty"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {editable
                      ? "Upload a file or create a folder to get started."
                      : "No items are available here."}
                  </EmptyDescription>
                </EmptyHeader>
                {editable && (
                  <Button
                    onClick={() => {
                      setName("");
                      setError("");
                      setEdit({ kind: "new" });
                    }}
                  >
                    New folder
                  </Button>
                )}
              </Empty>
            ) : (
              <Table className="sm:min-w-[570px]">
                <TableHeader>
                  {table.getHeaderGroups().map((g) => (
                    <TableRow key={g.id}>
                      {g.headers.map((h, i) => (
                        <TableHead
                          key={h.id}
                          className={cn(
                            "h-10 px-2 sm:px-4 text-xs font-medium text-muted-foreground",
                            (i === 1 || i === 3) && "hidden sm:table-cell",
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
                          onClick={() => setSelectedId(row.id)}
                          onDoubleClick={() => navigateFolder(row.original)}
                          className="cursor-pointer h-12"
                        >
                          {row.getVisibleCells().map((cell, i) => (
                            <TableCell
                              key={cell.id}
                              className={cn(
                                "px-2 sm:px-4 py-1.5",
                                (i === 1 || i === 3) && "hidden sm:table-cell",
                                i === 0 ? "max-w-[150px] sm:max-w-[280px]" : "",
                              )}
                            >
                              {flexRender(cell.column.columnDef.cell, cell.getContext())}
                            </TableCell>
                          ))}
                        </TableRow>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuGroup>
                          {actions(row.original).map((a) => (
                            <ContextMenuItem
                              key={a.label}
                              disabled={a.disabled}
                              variant={a.destructive ? "destructive" : "default"}
                              onSelect={a.run}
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
          <div className="flex items-center justify-between px-4 text-xs text-muted-foreground">
            <span>{page?.items.length ?? 0} items</span>
            <span>{location?.permission === "read" ? "Read only" : "Mock directory"}</span>
          </div>
        </Card>
        {wide && detail && <Card className="workspace-panel sticky top-4">{detail}</Card>}
      </div>
      {!wide && (
        <Sheet
          open={!!selected}
          onOpenChange={(v) => {
            if (!v) setSelectedId(null);
          }}
        >
          <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-2xl">
            <SheetHeader>
              <SheetTitle>File details</SheetTitle>
              <SheetDescription>Selected item</SheetDescription>
            </SheetHeader>
            {detail}
          </SheetContent>
        </Sheet>
      )}
      <Dialog
        open={!!edit}
        onOpenChange={(v) => {
          if (!v) setEdit(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{edit?.kind === "new" ? "New folder" : "Rename item"}</DialogTitle>
            <DialogDescription>Changes are saved only in this mock session.</DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!edit) return;
              const ok = mutate(
                () =>
                  edit.kind === "new"
                    ? addResource(state, session, folderId!, name.trim())
                    : renameResource(state, session, edit.resource!.id, name.trim()),
                edit.kind === "new" ? "Folder created" : "Name updated",
              );
              if (ok) setEdit(null);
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
                  onChange={(e) => setName(e.target.value)}
                />
                {error && <FieldDescription role="alert">{error}</FieldDescription>}
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => setEdit(null)}>
                Cancel
              </Button>
              <Button type="submit">{edit?.kind === "new" ? "Create folder" : "Save name"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={!!deleting}
        onOpenChange={(v) => {
          if (!v) setDeleting(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the item and any descendants from the mock session only.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleting) {
                  mutate(() => removeResource(state, session, deleting.id), "Item deleted");
                  setSelectedId(null);
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog
        open={!!relocate}
        onOpenChange={(v) => {
          if (!v) setRelocate(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {relocate?.copy ? "Copy" : "Move"} {relocate?.resource.name}
            </DialogTitle>
            <DialogDescription>
              Choose a writable folder within the same user space.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                relocate &&
                mutate(
                  () =>
                    relocateResource(
                      state,
                      session,
                      relocate.resource.id,
                      destination,
                      relocate.copy,
                    ),
                  relocate.copy ? "Item copied" : "Item moved",
                )
              ) {
                setRelocate(null);
                setSelectedId(null);
              }
            }}
          >
            <Field>
              <FieldLabel htmlFor="destination">Destination</FieldLabel>
              <select
                id="destination"
                required
                value={destination}
                onChange={(e) => setDestination(e.target.value)}
                className="rounded-md border bg-card p-2 text-sm"
              >
                <option value="">Choose a folder</option>
                {destinations.map((r) => (
                  <option key={r.id} value={r.id}>
                    {visible(state, session, r)?.path}
                  </option>
                ))}
              </select>
              {!destinations.length && (
                <FieldDescription>No eligible destination.</FieldDescription>
              )}
              {error && <FieldDescription role="alert">{error}</FieldDescription>}
            </Field>
            <DialogFooter>
              <Button variant="outline" type="button" onClick={() => setRelocate(null)}>
                Cancel
              </Button>
              <Button disabled={!destination} type="submit">
                {relocate?.copy ? "Copy here" : "Move here"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
function ResourceDetails({
  resource: r,
  onClose,
  actions,
}: {
  resource: Resource;
  onClose: () => void;
  actions: Action[];
}) {
  const Icon = itemIcon(r);
  return (
    <>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle>Details</CardTitle>
          <Button variant="ghost" size="icon" aria-label="Close details" onClick={onClose}>
            <X />
          </Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex items-center gap-3">
          <div className="grid size-14 shrink-0 place-items-center rounded-xl bg-muted">
            <Icon className="size-7" />
          </div>
          <div className="min-w-0">
            <p className="break-words font-semibold">{r.name}</p>
            <p className="mt-1 text-xs text-muted-foreground">{typeName(r)}</p>
          </div>
        </div>
        <Badge variant="secondary" className="w-fit">
          {r.permission === "write" ? "Read & write" : "Read only"}
        </Badge>
        <dl className="flex flex-col gap-4 text-sm">
          {[
            ["Location", r.path],
            ["Size", r.kind === "directory" ? "—" : formatBytes(r.size)],
            ["Created", formatDate(r.createdAt)],
            ["Modified", formatDate(r.modifiedAt)],
          ].map(([key, value]) => (
            <div key={key} className="flex flex-col gap-1">
              <dt className="text-xs text-muted-foreground">{key}</dt>
              <dd className="break-words">{value}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap gap-2">
          {actions
            .filter((a) => ["Download (mock)", "Rename", "Open folder"].includes(a.label))
            .map((a) => (
              <Button key={a.label} variant="outline" disabled={a.disabled} onClick={a.run}>
                <a.icon data-icon="inline-start" />
                {a.label}
              </Button>
            ))}
          <ActionMenus actions={actions} label={r.name} />
        </div>
      </CardContent>
    </>
  );
}
