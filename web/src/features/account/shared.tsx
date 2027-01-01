import { useState, useRef, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, ChevronRight, ArrowLeft } from "lucide-react";
import { toast } from "sonner";
import { api, expectData, errorMessage } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { Resource } from "@/lib/api/types";
import { scopedPermission, type DirectoryChoice, type DirectoryRoot } from "./scope";
export { passwordValid, type DirectoryChoice, type DirectoryRoot } from "./scope";

export const originHeader = () => ({ Origin: window.location.origin });
export const permissionLabel = (permission: "read" | "write") =>
  permission === "read" ? "Read only" : "Read & write";
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  const { session } = useSession();
  const client = useQueryClient();
  async function run(action: () => Promise<void>, message?: string) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
      if (message) toast.success(message);
      void client.invalidateQueries({ queryKey: ["session", session.id] });
    } catch (e) {
      const message = errorMessage(e);
      setError(message);
      toast.error(message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}
export function QueryNotice({
  pending,
  error,
  retry,
  children,
}: {
  pending: boolean;
  error: unknown;
  retry: () => void;
  children: ReactNode;
}) {
  if (pending)
    return (
      <div className="flex flex-col gap-2" aria-label="Loading">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  if (error)
    return (
      <div role="alert" className="flex flex-col gap-2 text-sm">
        <p className="text-destructive break-words">{errorMessage(error)}</p>
        <Button type="button" size="sm" variant="outline" onClick={retry}>
          Retry
        </Button>
      </div>
    );
  return <>{children}</>;
}
export function More({
  hasMore,
  loading,
  onClick,
}: {
  hasMore: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  return hasMore ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-full"
      disabled={loading}
      onClick={onClick}
    >
      {loading ? "Loading…" : "Load more"}
    </Button>
  ) : null;
}
export function useRoots(enabled = true) {
  const { session } = useSession();
  return useQuery({
    queryKey: ["session", session.id, "user-picker-roots"],
    queryFn: async ({ signal }) => expectData(await api.GET("/resources/roots", { signal })).roots,
    enabled,
  });
}
export function DirectoryPicker({
  roots,
  onSelect,
  selected,
}: {
  roots: DirectoryRoot[];
  onSelect: (choice: DirectoryChoice | null) => void;
  selected: DirectoryChoice | null;
}) {
  const { session } = useSession();
  const [stack, setStack] = useState<DirectoryChoice[]>([]);
  const current = stack[stack.length - 1];
  const root = stack[0];
  const query = useInfiniteQuery({
    queryKey: ["session", session.id, "user-picker-children", current?.id],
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
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  function browse(r: DirectoryChoice) {
    setStack((s) => [...s, r]);
    onSelect(r);
  }
  function chooseChild(r: Resource) {
    browse({
      id: r.id,
      path: r.path,
      permission: scopedPermission(root?.permission ?? "read", r.permission),
    });
  }
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Go to parent directory"
          disabled={!current}
          onClick={() => {
            const next = stack.slice(0, -1);
            setStack(next);
            onSelect(next[next.length - 1] ?? null);
          }}
        >
          <ArrowLeft />
        </Button>
        <p className="min-w-0 flex-1 truncate text-xs font-medium" title={current?.path}>
          {current?.path ?? "Choose a root"}
        </p>
      </div>
      <div className="max-h-44 overflow-y-auto flex flex-col gap-1">
        {!current ? (
          roots.length ? (
            roots.map((r) => (
              <Button
                key={r.id}
                type="button"
                variant="ghost"
                className="w-full justify-start text-left"
                onClick={() =>
                  browse({ id: r.id, path: r.path ?? r.name, permission: r.permission })
                }
              >
                <Folder className="text-folder" />
                <span className="truncate flex-1">{r.path ?? r.name}</span>
                <ChevronRight />
              </Button>
            ))
          ) : (
            <p className="p-2 text-xs text-muted-foreground">No eligible root directories.</p>
          )
        ) : (
          <QueryNotice
            pending={query.isPending}
            error={query.error}
            retry={() => void query.refetch()}
          >
            {query.data?.pages
              .flatMap((p) => p.items)
              .filter((r) => r.kind === "directory")
              .map((r) => (
                <Button
                  key={r.id}
                  type="button"
                  variant="ghost"
                  className="w-full justify-start text-left"
                  onClick={() => chooseChild(r)}
                >
                  <Folder className="text-folder" />
                  <span className="truncate flex-1">{r.name}</span>
                  <ChevronRight />
                </Button>
              ))}
            {!query.data?.pages.some((p) => p.items.some((r) => r.kind === "directory")) &&
              !query.hasNextPage && (
                <p className="p-2 text-xs text-muted-foreground">No subdirectories.</p>
              )}
            <More
              hasMore={query.hasNextPage}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          </QueryNotice>
        )}
      </div>
      <p className="text-xs break-words text-muted-foreground">
        {selected ? `Selected: ${selected.path}` : "Open a directory to select it."}
      </p>
    </div>
  );
}
