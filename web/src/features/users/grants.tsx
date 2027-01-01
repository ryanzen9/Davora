import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FolderKey, Plus } from "lucide-react";
import { api, expectData, expectOk } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import type { User, Grant } from "@/lib/api/types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  QueryNotice,
  More,
  useAction,
  useRoots,
  originHeader,
  permissionLabel,
  DirectoryPicker,
  type DirectoryChoice,
} from "@/features/account/shared";

export function GrantsPanel({ user }: { user: User }) {
  const { session } = useSession();
  const query = useInfiniteQuery({
    queryKey: ["session", session.id, "grants", user.id],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      expectData(
        await api.GET("/admin/users/{id}/grants", {
          params: { path: { id: user.id }, query: { limit: 50, cursor: pageParam } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const [create, setCreate] = useState(false);
  const [revoke, setRevoke] = useState<Grant | null>(null);
  const action = useAction();
  const items = query.data?.pages.flatMap((p) => p.grants) ?? [];
  const eligible = user.role === "user" && !user.disabledAt;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-2 justify-between items-start">
        <p className="text-xs text-muted-foreground">
          Authorized directories in addition to the user's own space.
        </p>
        <Button size="sm" variant="outline" disabled={!eligible} onClick={() => setCreate(true)}>
          <Plus />
          Grant
        </Button>
      </div>
      <QueryNotice pending={query.isPending} error={query.error} retry={() => void query.refetch()}>
        {items.length === 0 && (
          <p className="text-sm text-muted-foreground">No directory grants.</p>
        )}
        {items.map((g) => (
          <div key={g.id} className="rounded-lg border p-2.5 flex flex-col gap-2">
            <div className="flex items-start gap-2">
              <FolderKey className="size-4 shrink-0 mt-1 text-folder" />
              <div className="flex-1 min-w-0">
                <p className="break-words text-sm font-medium">
                  {g.path ?? "Directory unavailable"}
                </p>
                <p className="text-xs text-muted-foreground break-words">
                  {g.ownerId ? `Owner: ${g.ownerId}` : "Owner unavailable"}
                </p>
                <p className="text-xs text-muted-foreground">{permissionLabel(g.permission)}</p>
              </div>
              <Badge variant={g.revokedAt ? "outline" : g.path === null ? "destructive" : "accent"}>
                {g.revokedAt ? "Revoked" : g.path === null ? "Unavailable" : "Granted"}
              </Badge>
            </div>
            {!g.revokedAt && (
              <div className="flex flex-wrap gap-2 items-center">
                <Select
                  value={g.permission}
                  disabled={action.busy || g.path === null}
                  onValueChange={(v) =>
                    void action.run(async () => {
                      expectData(
                        await api.PATCH("/admin/users/{id}/grants/{grantId}", {
                          params: { path: { id: user.id, grantId: g.id }, header: originHeader() },
                          body: { permission: v === "write" ? "write" : "read" },
                        }),
                      );
                    }, "Permission updated")
                  }
                >
                  <SelectTrigger size="sm" aria-label="Directory permission">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="read">Read only</SelectItem>
                    <SelectItem value="write">Read & write</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={action.busy}
                  onClick={() => {
                    action.setError("");
                    setRevoke(g);
                  }}
                >
                  Revoke
                </Button>
              </div>
            )}
          </div>
        ))}
        <More
          hasMore={query.hasNextPage}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        />
      </QueryNotice>
      {action.error && !revoke && (
        <p role="alert" className="text-sm text-destructive">
          {action.error}
        </p>
      )}
      {create && <GrantDialog user={user} close={() => setCreate(false)} />}
      <Dialog
        open={!!revoke}
        onOpenChange={(o) => {
          if (!o && !action.busy) setRevoke(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke directory access?</DialogTitle>
            <DialogDescription>
              This removes {user.username}'s grant for {revoke?.path ?? "this directory"}. Other
              grants are unchanged.
            </DialogDescription>
          </DialogHeader>
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={action.busy} onClick={() => setRevoke(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  if (!revoke) return;
                  expectOk(
                    await api.DELETE("/admin/users/{id}/grants/{grantId}", {
                      params: { path: { id: user.id, grantId: revoke.id }, header: originHeader() },
                    }),
                  );
                  setRevoke(null);
                }, "Directory grant revoked")
              }
            >
              {action.busy ? "Revoking…" : "Revoke grant"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
function GrantDialog({ user, close }: { user: User; close: () => void }) {
  const roots = useRoots();
  const [selected, setSelected] = useState<DirectoryChoice | null>(null);
  const [permission, setPermission] = useState<"read" | "write">("read");
  const action = useAction();
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !action.busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Grant directory access</DialogTitle>
          <DialogDescription>
            Choose a directory outside {user.username}'s own space.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!selected) return;
            void action.run(async () => {
              expectData(
                await api.POST("/admin/users/{id}/grants", {
                  params: { path: { id: user.id }, header: originHeader() },
                  body: { resourceId: selected.id, permission },
                }),
              );
              close();
            }, "Directory access granted");
          }}
        >
          <Field>
            <FieldLabel>Directory</FieldLabel>
            <QueryNotice
              pending={roots.isPending}
              error={roots.error}
              retry={() => void roots.refetch()}
            >
              <DirectoryPicker
                roots={(roots.data ?? []).filter((r) => r.name !== user.username)}
                onSelect={setSelected}
                selected={selected}
              />
            </QueryNotice>
          </Field>
          <Field>
            <FieldLabel>Permission</FieldLabel>
            <Select
              value={permission}
              onValueChange={(v) => setPermission(v === "write" ? "write" : "read")}
            >
              <SelectTrigger className="w-full" aria-label="Grant permission">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="read">Read only</SelectItem>
                <SelectItem value="write">Read & write</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" type="button" disabled={action.busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={action.busy || !selected}>
              {action.busy ? "Granting…" : "Grant access"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
