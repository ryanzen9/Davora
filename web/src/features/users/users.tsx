import { useInlineDetails } from "@/hooks/use-workspace-layout";
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Plus, Users, Shield, List, X, MoreHorizontal } from "lucide-react";
import { api, expectData, expectOk } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import type { User, Usage } from "@/lib/api/types";
import { formatBytes, formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import {
  Table,
  TableHeader,
  TableRow,
  TableHead,
  TableBody,
  TableCell,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FieldGroup, Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import { Progress } from "@/components/ui/progress";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { CredentialPanel } from "@/features/account/credentials";
import {
  QueryNotice,
  More,
  useAction,
  originHeader,
  passwordValid,
} from "@/features/account/shared";
import { GrantsPanel } from "./grants";

export function UsersPage() {
  const { session } = useSession();
  return session.capabilities.manageUsers ? (
    <AdminUsers />
  ) : (
    <section className="text-sm text-muted-foreground">
      You do not have access to user management.
    </section>
  );
}
function AdminUsers() {
  const { session } = useSession();
  const query = useInfiniteQuery({
    queryKey: ["session", session.id, "users"],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      expectData(
        await api.GET("/admin/users", {
          params: { query: { limit: 50, cursor: pageParam } },
          signal,
        }),
      ),
    getNextPageParam: (p) => p.nextCursor ?? undefined,
  });
  const summary = useQuery({
    queryKey: ["session", session.id, "users-summary"],
    enabled: session.capabilities.manageSystem,
    queryFn: async ({ signal }) => expectData(await api.GET("/admin/system/status", { signal })),
  });
  const users = query.data?.pages.flatMap((p) => p.users) ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const wide = useInlineDetails();
  const [create, setCreate] = useState(false);
  const [status, setStatus] = useState<User | null>(null);
  const [reset, setReset] = useState<User | null>(null);
  const details = selected && (
    <UserDetails
      key={selected}
      id={selected}
      close={() => setSelected(null)}
      onStatus={setStatus}
      onReset={setReset}
    />
  );
  return (
    <section className="@container/workspace flex flex-col gap-5 min-w-0">
      <div className="flex flex-wrap justify-between items-end gap-3">
        <div>
          <h1 className="page-title">Users</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Manage accounts, directory access and device credentials.
          </p>
        </div>
        <Button size="lg" onClick={() => setCreate(true)}>
          <Plus data-icon="inline-start" />
          Create user
        </Button>
      </div>
      <div className="grid grid-cols-2 @min-[32rem]/workspace:grid-cols-3 gap-4">
        {[
          {
            label: "Total users",
            value: summary.data?.totals?.users,
            icon: Users,
            pending: summary.isFetching,
          },
          {
            label: "Active accounts",
            value: summary.data?.totals?.activeUsers,
            icon: Shield,
            pending: summary.isFetching,
          },
          {
            label: "Loaded users",
            value: query.data ? users.length : undefined,
            icon: List,
            pending: query.isPending,
          },
        ].map((s) => (
          <Card key={s.label} className="last:col-span-full @min-[32rem]/workspace:last:col-span-1">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardDescription>{s.label}</CardDescription>
                <s.icon className="size-4 text-primary" />
              </div>
            </CardHeader>
            <CardContent className="text-2xl font-semibold tabular-nums">
              {s.value ?? (s.pending ? <Skeleton className="h-8 w-14" /> : "—")}
            </CardContent>
          </Card>
        ))}
      </div>
      <div
        className={
          wide && selected
            ? "grid gap-4 min-w-0 items-start grid-cols-[minmax(0,1fr)_clamp(18rem,34cqi,22rem)]"
            : "grid gap-4 min-w-0"
        }
      >
        <Card className="workspace-panel @container/list min-w-0">
          <CardHeader>
            <CardTitle>All users</CardTitle>
            <CardDescription>
              {query.data
                ? `${users.length} loaded accounts${query.hasNextPage ? " — more available" : ""}`
                : "Accounts in this workspace"}
            </CardDescription>
          </CardHeader>
          <CardContent className="px-0">
            <div className="px-4">
              <QueryNotice
                pending={query.isPending}
                error={query.error}
                retry={() => void query.refetch()}
              >
                {!users.length && (
                  <p className="text-sm text-muted-foreground pb-2">No users found.</p>
                )}
              </QueryNotice>
            </div>
            {users.length > 0 && (
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Username</TableHead>
                    <TableHead className="hidden @min-[32rem]/list:table-cell w-24">Role</TableHead>
                    <TableHead className="hidden @min-[17rem]/list:table-cell w-24">
                      Status
                    </TableHead>
                    <TableHead className="hidden @min-[44rem]/list:table-cell w-36">
                      Created
                    </TableHead>
                    <TableHead className="w-16">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.map((u) => (
                    <TableRow
                      key={u.id}
                      data-state={selected === u.id ? "selected" : undefined}
                      onClick={() => setSelected(u.id)}
                      className="h-14 cursor-pointer"
                    >
                      <TableCell className="pl-4">
                        <button
                          className="flex w-full min-w-0 items-center gap-2 text-left font-medium"
                          onClick={() => setSelected(u.id)}
                        >
                          <Avatar className="hidden @min-[22rem]/list:flex">
                            <AvatarFallback>{u.username.slice(0, 2).toUpperCase()}</AvatarFallback>
                          </Avatar>
                          <span className="min-w-0">
                            <span className="block truncate" title={u.username}>
                              {u.username}
                            </span>
                            <span className="block text-xs font-normal capitalize text-muted-foreground @min-[32rem]/list:hidden">
                              {u.role}
                              <span className="@min-[17rem]/list:hidden">
                                {u.disabledAt ? " · Disabled" : " · Active"}
                              </span>
                            </span>
                          </span>
                        </button>
                      </TableCell>
                      <TableCell className="hidden @min-[32rem]/list:table-cell capitalize">
                        {u.role}
                      </TableCell>
                      <TableCell className="hidden @min-[17rem]/list:table-cell">
                        <Badge variant={u.disabledAt ? "outline" : "accent"}>
                          {u.disabledAt ? "Disabled" : "Active"}
                        </Badge>
                      </TableCell>
                      <TableCell className="hidden @min-[44rem]/list:table-cell w-36 text-muted-foreground">
                        {formatDate(u.createdAt)}
                      </TableCell>
                      <TableCell>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Actions for ${u.username}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuGroup>
                              <DropdownMenuItem onSelect={() => setSelected(u.id)}>
                                View details
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                variant={u.disabledAt ? "default" : "destructive"}
                                onSelect={() => setStatus(u)}
                              >
                                {u.disabledAt ? "Enable" : "Disable"} user
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                disabled={u.role !== "user"}
                                onSelect={() => setReset(u)}
                              >
                                Reset password
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <div className="px-4 pt-3">
              <More
                hasMore={query.hasNextPage}
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              />
            </div>
          </CardContent>
        </Card>
        {wide && details}
      </div>
      {!wide && (
        <Sheet
          open={!!selected}
          onOpenChange={(open) => {
            if (!open) setSelected(null);
          }}
        >
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className="max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-2xl [&>[data-slot=card]]:shrink-0 [&>[data-slot=card]]:rounded-none [&>[data-slot=card]]:bg-transparent [&>[data-slot=card]]:shadow-none [&>[data-slot=card]]:ring-0"
          >
            <SheetTitle className="sr-only">User details</SheetTitle>
            <SheetDescription className="sr-only">Manage the selected account</SheetDescription>
            {details}
          </SheetContent>
        </Sheet>
      )}
      {create && (
        <UserForm
          close={() => setCreate(false)}
          succeeded={(id) => {
            setCreate(false);
            setSelected(id);
          }}
        />
      )}
      {reset && (
        <UserForm user={reset} close={() => setReset(null)} succeeded={() => setReset(null)} />
      )}
      {status && <ChangeStatusDialog user={status} close={() => setStatus(null)} />}
    </section>
  );
}
function UserDetails({
  id,
  close,
  onStatus,
  onReset,
}: {
  id: string;
  close: () => void;
  onStatus: (user: User) => void;
  onReset: (user: User) => void;
}) {
  const { session } = useSession();
  const q = useQuery({
    queryKey: ["session", session.id, "user-detail", id],
    queryFn: async ({ signal }) =>
      expectData(await api.GET("/admin/users/{id}", { params: { path: { id } }, signal })).user,
  });
  const user = q.data;
  return (
    <Card className="workspace-panel min-w-0">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            {user ? (
              <>
                <Avatar className="size-10">
                  <AvatarFallback>{user.username.slice(0, 2).toUpperCase()}</AvatarFallback>
                </Avatar>
                <div className="min-w-0">
                  <CardTitle className="break-all capitalize">{user.username}</CardTitle>
                  <CardDescription className="capitalize">
                    {user.role} · {user.disabledAt ? "Disabled" : "Active"}
                  </CardDescription>
                </div>
              </>
            ) : (
              <CardTitle>User details</CardTitle>
            )}
          </div>
          <Button variant="ghost" size="icon" aria-label="Close user details" onClick={close}>
            <X />
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        <QueryNotice pending={q.isPending} error={q.error} retry={() => void q.refetch()}>
          {user && (
            <Tabs defaultValue="account">
              <TabsList className="w-full">
                <TabsTrigger value="account">Account</TabsTrigger>
                <TabsTrigger value="grants">Access</TabsTrigger>
                <TabsTrigger value="devices">Devices</TabsTrigger>
              </TabsList>
              <TabsContent value="account" className="flex flex-col gap-4 pt-4">
                <dl className="flex flex-col gap-2 text-sm">
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Created</dt>
                    <dd>{formatDate(user.createdAt)}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Status</dt>
                    <dd>{user.disabledAt ? "Disabled" : "Active"}</dd>
                  </div>
                </dl>
                <Separator />
                <UsagePanel user={user} />
                <Separator />
                <Button
                  variant="outline"
                  className={
                    !user.disabledAt
                      ? "text-destructive hover:bg-destructive/10 hover:text-destructive"
                      : undefined
                  }
                  onClick={() => onStatus(user)}
                >
                  {user.disabledAt ? "Enable" : "Disable"} user
                </Button>
                <Button
                  variant="outline"
                  disabled={user.role !== "user"}
                  onClick={() => onReset(user)}
                >
                  Reset password
                </Button>
                {user.role === "admin" && (
                  <p className="text-xs text-muted-foreground">
                    Administrators must change their own password.
                  </p>
                )}
              </TabsContent>
              <TabsContent value="grants" className="pt-4">
                <GrantsPanel user={user} />
              </TabsContent>
              <TabsContent value="devices" className="pt-4">
                <CredentialPanel user={user} />
              </TabsContent>
            </Tabs>
          )}
        </QueryNotice>
      </CardContent>
    </Card>
  );
}
function UsagePanel({ user }: { user: User }) {
  const { session } = useSession();
  const q = useQuery({
    queryKey: ["session", session.id, "user-usage", user.id],
    queryFn: async ({ signal }) =>
      expectData(
        await api.GET("/admin/users/{id}/usage", { params: { path: { id: user.id } }, signal }),
      ).usage,
  });
  return (
    <QueryNotice pending={q.isPending} error={q.error} retry={() => void q.refetch()}>
      {q.data && <QuotaForm key={`${user.id}:${q.data.quotaBytes}`} user={user} used={q.data} />}
    </QueryNotice>
  );
}
function QuotaForm({ user, used }: { user: User; used: Usage }) {
  const [quota, setQuota] = useState(
    used.quotaBytes === null ? "" : String(used.quotaBytes / 1024 ** 3),
  );
  const action = useAction();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-between text-sm">
        <span className="text-muted-foreground">Files owned</span>
        <span>{used.fileCount}</span>
      </div>
      <div>
        <p className="font-medium text-sm">Storage usage</p>
        <p className="text-xl font-semibold my-2">
          {formatBytes(used.usedBytes)}{" "}
          <span className="text-xs text-muted-foreground font-normal">
            {used.quotaBytes === null ? "used" : `of ${formatBytes(used.quotaBytes)}`}
          </span>
        </p>
        {used.quotaBytes !== null && (
          <Progress
            value={Math.min(100, (used.usedBytes / Math.max(1, used.quotaBytes)) * 100)}
            className="h-1.5"
          />
        )}
      </div>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const n = quota.trim() === "" ? null : Number(quota) * 1024 ** 3;
          if (n !== null && (!Number.isSafeInteger(n) || n < 0)) {
            action.setError("Enter a valid quota in GiB (whole bytes).");
            return;
          }
          void action.run(async () => {
            expectData(
              await api.PATCH("/admin/users/{id}/quota", {
                params: { path: { id: user.id }, header: originHeader() },
                body: { quotaBytes: n },
              }),
            );
          }, "Quota updated");
        }}
      >
        <Field>
          <FieldLabel htmlFor="quota">Quota (GiB)</FieldLabel>
          <div className="flex gap-2">
            <Input
              id="quota"
              type="number"
              min="0"
              step="any"
              placeholder="Unlimited"
              value={quota}
              onChange={(e) => setQuota(e.target.value)}
            />
            <Button variant="outline" type="submit" disabled={action.busy}>
              {action.busy ? "Saving…" : "Save"}
            </Button>
          </div>
          <FieldDescription>Leave blank for unlimited.</FieldDescription>
        </Field>
        {action.error && (
          <p role="alert" className="text-sm text-destructive">
            {action.error}
          </p>
        )}
      </form>
    </div>
  );
}
function UserForm({
  user,
  close,
  succeeded,
}: {
  user?: User;
  close: () => void;
  succeeded: (id: string) => void;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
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
          <DialogTitle>{user ? `Reset password for ${user.username}` : "Create user"}</DialogTitle>
          <DialogDescription>
            {user
              ? "Existing web sessions will be invalidated."
              : "New accounts are ordinary users with their own private directory."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!user && !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(username)) {
              action.setError("Choose a valid lowercase username.");
              return;
            }
            if (!passwordValid(password)) {
              action.setError("Use at least 12 characters and at most 256 UTF-8 bytes.");
              return;
            }
            if (password !== confirm) {
              action.setError("Passwords do not match.");
              return;
            }
            void action.run(
              async () => {
                if (user) {
                  expectOk(
                    await api.POST("/admin/users/{id}/reset-password", {
                      params: { path: { id: user.id }, header: originHeader() },
                      body: { password },
                    }),
                  );
                  succeeded(user.id);
                } else {
                  const result = expectData(
                    await api.POST("/admin/users", {
                      params: { header: originHeader() },
                      body: { username, password },
                    }),
                  );
                  succeeded(result.user.id);
                }
                setPassword("");
                setConfirm("");
              },
              user ? "Password reset" : "User created",
            );
          }}
        >
          <FieldGroup>
            {!user && (
              <Field>
                <FieldLabel htmlFor="username">Username</FieldLabel>
                <Input
                  id="username"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="off"
                  maxLength={64}
                />
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="account-new-password">
                {user ? "New password" : "Password"}
              </FieldLabel>
              <Input
                id="account-new-password"
                required
                minLength={12}
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
              <FieldDescription>12 characters minimum; 256 UTF-8 bytes maximum.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="account-confirm-password">Confirm password</FieldLabel>
              <Input
                id="account-confirm-password"
                required
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
          </FieldGroup>
          {action.error && (
            <p role="alert" className="text-sm text-destructive">
              {action.error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={action.busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" disabled={action.busy}>
              {action.busy ? "Saving…" : user ? "Reset password" : "Create user"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
function ChangeStatusDialog({ user, close }: { user: User; close: () => void }) {
  const { session, invalidateSession } = useSession();
  const action = useAction();
  const disable = !user.disabledAt;
  const label = disable ? "Disable" : "Enable";
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !action.busy) close();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {label} {user.username}?
          </DialogTitle>
          <DialogDescription>
            {disable
              ? "The account and its device connections will be disabled. The last active administrator cannot be disabled."
              : "The user will be able to sign in and use non-revoked device credentials."}
          </DialogDescription>
        </DialogHeader>
        {action.error && (
          <p role="alert" className="text-sm text-destructive">
            {action.error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={action.busy} onClick={close}>
            Cancel
          </Button>
          <Button
            variant={disable ? "destructive" : "default"}
            disabled={action.busy}
            onClick={() =>
              void action.run(
                async () => {
                  expectData(
                    await api.PATCH("/admin/users/{id}", {
                      params: { path: { id: user.id }, header: originHeader() },
                      body: { disabled: disable },
                    }),
                  );
                  close();
                  if (disable && session.id === user.id) invalidateSession();
                },
                `User ${disable ? "disabled" : "enabled"}`,
              )
            }
          >
            {action.busy ? "Saving…" : `${label} user`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
