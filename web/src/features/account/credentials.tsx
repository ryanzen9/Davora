import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Laptop, Plus, Unlink } from "lucide-react";
import { api, expectData, expectOk } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import type { components } from "@/lib/api/schema";
import type { User } from "@/lib/api/types";
import { formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  QueryNotice,
  More,
  useAction,
  useRoots,
  originHeader,
  permissionLabel,
  DirectoryPicker,
  type DirectoryChoice,
} from "./shared";
import { credentialRoots, scopedPermission } from "./scope";

export function CredentialPanel({ user }: { user?: User }) {
  const { session } = useSession();
  const userId = user?.id ?? session.id;
  const query = useInfiniteQuery({
    queryKey: ["session", session.id, "credentials", userId, user ? "admin" : "own"],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      user
        ? expectData(
            await api.GET("/admin/users/{id}/credentials", {
              params: { path: { id: userId }, query: { limit: 50, cursor: pageParam } },
              signal,
            }),
          )
        : expectData(
            await api.GET("/credentials", {
              params: { query: { limit: 50, cursor: pageParam } },
              signal,
            }),
          ),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const [create, setCreate] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; label: string } | null>(null);
  const [connection, setConnection] = useState<string | undefined>(undefined);
  const [showInfo, setShowInfo] = useState(false);
  const action = useAction();
  const entries = query.data?.pages.flatMap((p) => p.credentials) ?? [];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Device credentials are separate from account passwords.
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={!!user?.disabledAt}
          onClick={() => setCreate(true)}
        >
          <Plus />
          New
        </Button>
      </div>
      <QueryNotice pending={query.isPending} error={query.error} retry={() => void query.refetch()}>
        {entries.length === 0 && (
          <p className="text-sm text-muted-foreground">No device credentials.</p>
        )}
        {entries.map((c) => (
          <div key={c.id} className="flex flex-col gap-2 rounded-lg border p-2.5">
            <div className="flex items-center gap-2">
              <Laptop className="size-4 shrink-0 text-primary" />
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm break-words">{c.label}</p>
                <p className="text-xs text-muted-foreground break-words">
                  {c.scope} · {permissionLabel(c.permission)}
                </p>
                <p className="text-xs text-muted-foreground">{formatDate(c.createdAt)}</p>
              </div>
              <Badge variant={c.active ? "accent" : "outline"}>
                {c.revokedAt ? "Revoked" : c.active ? "Active" : "Inactive"}
              </Badge>
            </div>
            <div className="flex gap-2 flex-wrap">
              {!user && !!c.active && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setConnection(c.id);
                    setShowInfo(true);
                  }}
                >
                  Connection details
                </Button>
              )}
              {!c.revokedAt && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => setConfirm({ id: c.id, label: c.label })}
                >
                  <Unlink />
                  Revoke
                </Button>
              )}
            </div>
          </div>
        ))}
        <More
          hasMore={query.hasNextPage}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        />
      </QueryNotice>
      {!user && (
        <Button
          variant="outline"
          onClick={() => {
            setConnection(undefined);
            setShowInfo(true);
          }}
        >
          WebDAV connection instructions
        </Button>
      )}
      {create && <CreateCredentialDialog user={user} close={() => setCreate(false)} />}
      {showInfo && <ConnectionDialog credentialId={connection} close={() => setShowInfo(false)} />}
      <Dialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open && !action.busy) {
            setConfirm(null);
            action.setError("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke credential?</DialogTitle>
            <DialogDescription>
              Devices using {confirm?.label} will no longer be able to connect.
            </DialogDescription>
          </DialogHeader>
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={action.busy} onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  if (!confirm) return;
                  if (user)
                    expectOk(
                      await api.DELETE("/admin/users/{id}/credentials/{credentialId}", {
                        params: {
                          path: { id: userId, credentialId: confirm.id },
                          header: originHeader(),
                        },
                      }),
                    );
                  else
                    expectOk(
                      await api.DELETE("/credentials/{id}", {
                        params: { path: { id: confirm.id }, header: originHeader() },
                      }),
                    );
                  setConfirm(null);
                }, "Credential revoked")
              }
            >
              {action.busy ? "Revoking…" : "Revoke credential"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
function CreateCredentialDialog({ user, close }: { user?: User; close: () => void }) {
  const { session } = useSession();
  const roots = useRoots();
  const grants = useInfiniteQuery({
    queryKey: ["session", session.id, "credential-target-grants", user?.id],
    enabled: !!user,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      expectData(
        await api.GET("/admin/users/{id}/grants", {
          params: { path: { id: user!.id }, query: { limit: 50, cursor: pageParam } },
          signal,
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  const [label, setLabel] = useState("");
  const [permission, setPermission] = useState<"read" | "write">("read");
  const [selected, setSelected] = useState<DirectoryChoice | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const action = useAction();
  const username = user?.username ?? session.username;
  const unique = credentialRoots(
    roots.data ?? [],
    session,
    user,
    grants.data?.pages.flatMap((p) => p.grants) ?? [],
  );
  // Keep the one-time secret only in this mounted dialog state, never query/mutation cache or storage.
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !action.busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{secret ? "Save device password" : "Create device credential"}</DialogTitle>
          <DialogDescription>
            {secret
              ? "This password is shown once. Save it securely before closing."
              : `Choose a directory available to ${username} and a device permission.`}
          </DialogDescription>
        </DialogHeader>
        {secret ? (
          <div className="flex flex-col gap-3">
            <Field>
              <FieldLabel htmlFor="dav-device-secret">One-time device password</FieldLabel>
              <Input
                id="dav-device-secret"
                readOnly
                value={secret}
                className="font-mono"
                onFocus={(e) => e.target.select()}
                autoComplete="off"
              />
              <FieldDescription>
                Use the account username and this password for WebDAV. Do not share it in logs or
                chat.
              </FieldDescription>
            </Field>
            {!user && createdId && <ConnectionDetails credentialId={createdId} />}
            <DialogFooter>
              <Button onClick={close}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!selected || !label.trim() || label.trim().length > 120) return;
              const body: components["schemas"]["CreateCredential"] = {
                label: label.trim(),
                resourceId: selected.id,
                permission: scopedPermission(selected.permission, permission),
              };
              void action.run(async () => {
                const result = user
                  ? expectData(
                      await api.POST("/admin/users/{id}/credentials", {
                        params: { path: { id: user.id }, header: originHeader() },
                        body,
                      }),
                    )
                  : expectData(
                      await api.POST("/credentials", { params: { header: originHeader() }, body }),
                    );
                setSecret(result.credential.secret);
                setCreatedId(result.credential.id);
              }, "Device credential created");
            }}
          >
            <Field>
              <FieldLabel htmlFor="device-label">Device label</FieldLabel>
              <Input
                id="device-label"
                required
                maxLength={120}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="MacBook"
              />
            </Field>
            <Field>
              <FieldLabel>Scope directory</FieldLabel>
              <QueryNotice
                pending={roots.isPending || (!!user && grants.isPending)}
                error={roots.error ?? (user ? grants.error : null)}
                retry={() => {
                  void roots.refetch();
                  if (user) void grants.refetch();
                }}
              >
                <DirectoryPicker
                  roots={unique}
                  onSelect={(choice) => {
                    setSelected(choice);
                    if (choice?.permission === "read") setPermission("read");
                  }}
                  selected={selected}
                />
                {user && (
                  <More
                    hasMore={grants.hasNextPage}
                    loading={grants.isFetchingNextPage}
                    onClick={() => void grants.fetchNextPage()}
                  />
                )}
              </QueryNotice>
            </Field>
            <Field>
              <FieldLabel>Permission</FieldLabel>
              <Select
                value={permission}
                onValueChange={(v) => setPermission(v === "write" ? "write" : "read")}
                disabled={selected?.permission === "read"}
              >
                <SelectTrigger className="w-full" aria-label="Device permission">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="read">Read only</SelectItem>
                  <SelectItem value="write">Read & write</SelectItem>
                </SelectContent>
              </Select>
              {selected?.permission === "read" && (
                <FieldDescription>
                  A read-only grant cannot issue write credentials.
                </FieldDescription>
              )}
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
              <Button type="submit" disabled={action.busy || !selected || !label.trim()}>
                {action.busy ? "Creating…" : "Create credential"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
function ConnectionDetails({ credentialId }: { credentialId?: string }) {
  const { session } = useSession();
  const query = useQuery({
    queryKey: ["session", session.id, "connection-info", credentialId],
    queryFn: async ({ signal }) =>
      expectData(
        await api.GET("/connection-info", { params: { query: { credentialId } }, signal }),
      ),
  });
  return (
    <QueryNotice pending={query.isPending} error={query.error} retry={() => void query.refetch()}>
      {query.data && (
        <div className="flex flex-col gap-2 text-sm">
          <Field>
            <FieldLabel htmlFor="connection-url">Server URL</FieldLabel>
            <Input
              id="connection-url"
              readOnly
              value={query.data.url}
              className="font-mono text-xs! md:text-xs!"
              onFocus={(e) => e.target.select()}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="connection-username">Username</FieldLabel>
            <Input
              id="connection-username"
              readOnly
              value={query.data.username}
              onFocus={(e) => e.target.select()}
            />
          </Field>
          <p className="text-xs text-muted-foreground break-words">
            Scope: {query.data.scope} · {query.data.authentication}
            {query.data.permission ? ` · ${permissionLabel(query.data.permission)}` : ""}
          </p>
          <p className="text-xs text-muted-foreground">{query.data.password}</p>
        </div>
      )}
    </QueryNotice>
  );
}
function ConnectionDialog({ credentialId, close }: { credentialId?: string; close: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>WebDAV connection</DialogTitle>
          <DialogDescription>
            Use the server URL, account username and the one-time device password in your WebDAV
            client.
          </DialogDescription>
        </DialogHeader>
        <ConnectionDetails credentialId={credentialId} />
        <DialogFooter>
          <Button onClick={close}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
