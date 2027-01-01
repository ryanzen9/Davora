import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Folder, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "@/lib/api/client";
import type { Resource } from "@/lib/api/types";
import { listFiles, resourceQueryKey } from "./files-api";

export function DestinationPicker({
  sessionId,
  source,
  onChoose,
  chosen,
  disabled,
}: {
  sessionId: string;
  source: Resource;
  onChoose: (resource: Resource | null) => void;
  chosen: Resource | null;
  disabled: boolean;
}) {
  const [folder, setFolder] = useState<string | null>(null);
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const query = useQuery({
    queryKey: [...resourceQueryKey(sessionId), "destination", folder, cursor],
    queryFn: ({ signal }) => listFiles(folder, cursor, "name", "asc", signal),
  });
  const page = query.data;
  const selected = page?.directory;
  const isChosen = Boolean(chosen && selected && chosen.id === selected.id);
  const eligible =
    selected?.permission === "write" && !page?.breadcrumbs.some((b) => b.id === source.id);
  const go = (id: string | null) => {
    setCursors([undefined]);
    setFolder(id);
    onChoose(null);
  };
  return (
    <div className="flex flex-col gap-2 rounded-xl border p-3">
      <div className="flex flex-wrap items-center gap-1 text-xs">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={() => go(null)}
        >
          All directories
        </Button>
        {page?.breadcrumbs.map((b) => (
          <span key={b.id} className="flex items-center gap-1">
            <ChevronRight className="size-3" />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => go(b.id)}
            >
              {b.name}
            </Button>
          </span>
        ))}
      </div>
      <div className="max-h-56 min-h-20 overflow-y-auto">
        {query.isPending ? (
          <div className="space-y-2">
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
          </div>
        ) : query.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {errorMessage(query.error)}{" "}
            <Button type="button" size="sm" variant="ghost" onClick={() => void query.refetch()}>
              Retry
            </Button>
          </p>
        ) : (
          page?.items
            .filter((r) => r.kind === "directory")
            .map((r) => (
              <Button
                type="button"
                variant="ghost"
                className="w-full justify-start"
                key={r.id}
                disabled={
                  disabled ||
                  r.id === source.id ||
                  !!page.breadcrumbs.some((b) => b.id === source.id)
                }
                onClick={() => go(r.id)}
              >
                <Folder className="text-folder" />
                <span className="truncate">{r.name}</span>
                {r.permission === "read" && (
                  <span className="ml-auto text-xs text-muted-foreground">Read only</span>
                )}
              </Button>
            ))
        )}
        {!query.isPending && !query.isError && !page?.items.some((r) => r.kind === "directory") && (
          <p className="text-sm text-muted-foreground py-3">No subfolders on this page.</p>
        )}
      </div>
      <div className="flex justify-between items-center">
        <div className="flex gap-1 items-center">
          <Button
            type="button"
            aria-label="Previous destination page"
            variant="ghost"
            size="icon-sm"
            disabled={disabled || cursors.length === 1}
            onClick={() => setCursors((c) => c.slice(0, -1))}
          >
            <ArrowLeft />
          </Button>
          <span className="text-xs text-muted-foreground">Page {cursors.length}</span>
          <Button
            type="button"
            aria-label="Next destination page"
            variant="ghost"
            size="icon-sm"
            disabled={disabled || !page?.nextCursor}
            onClick={() => setCursors((c) => [...c, page!.nextCursor!])}
          >
            <ArrowRight />
          </Button>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={disabled || !eligible || query.isFetching}
          variant={isChosen ? "secondary" : "outline"}
          onClick={() => {
            if (eligible && selected) onChoose(selected);
          }}
        >
          {isChosen ? "Selected" : "Choose this folder"}
        </Button>
      </div>
    </div>
  );
}
