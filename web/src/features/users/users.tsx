import { useState } from "react";
import { Plus, Users, Shield, Laptop, FolderKey, X, MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { useMock } from "@/lib/api/mock-context";
import { formatBytes, formatDate, usage, type User, type Resource } from "@/lib/api/mock";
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

export function UsersPage() {
  const { state, update } = useMock();
  const [selected, setSelected] = useState<string | null>("u-alex"),
    [create, setCreate] = useState(false),
    [username, setUsername] = useState(""),
    [error, setError] = useState("");
  const user = state.users.users.find((u) => u.id === selected);
  const toggleUser = (u: User) => {
    if (
      u.role === "admin" &&
      !u.disabledAt &&
      state.users.users.filter((x) => x.role === "admin" && !x.disabledAt).length <= 1
    ) {
      toast.error("The last administrator cannot be disabled.");
      return;
    }
    const disabledAt = u.disabledAt ? null : new Date().toISOString();
    update({
      ...state,
      users: {
        ...state.users,
        users: state.users.users.map((x) => (x.id === u.id ? { ...x, disabledAt } : x)),
      },
    });
    toast.success(disabledAt ? "Mock user disabled" : "Mock user enabled");
  };
  return (
    <section className="flex flex-col gap-6 min-w-0">
      <div className="flex flex-wrap justify-between items-end gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Users</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Manage accounts, directory access and device credentials.
          </p>
        </div>
        <Button
          size="lg"
          onClick={() => {
            setUsername("");
            setError("");
            setCreate(true);
          }}
        >
          <Plus data-icon="inline-start" />
          Create user
        </Button>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        {[
          { label: "Total users", value: state.users.users.length, icon: Users },
          {
            label: "Active accounts",
            value: state.users.users.filter((x) => !x.disabledAt).length,
            icon: Shield,
          },
          {
            label: "Device credentials",
            value: state.credentials.credentials.filter((x) => x.active === 1).length,
            icon: Laptop,
          },
        ].map((s) => (
          <Card key={s.label} className="workspace-panel">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardDescription>{s.label}</CardDescription>
                <s.icon className="size-4 text-muted-foreground" />
              </div>
            </CardHeader>
            <CardContent className="text-2xl font-semibold tabular-nums">{s.value}</CardContent>
          </Card>
        ))}
      </div>
      <div
        className={
          user
            ? "grid gap-4 min-w-0 items-start xl:grid-cols-[minmax(0,1fr)_22rem]"
            : "grid gap-4 min-w-0"
        }
      >
        <Card className="workspace-panel min-w-0">
          <CardHeader>
            <CardTitle>All users</CardTitle>
            <CardDescription>{state.users.users.length} accounts in this workspace</CardDescription>
          </CardHeader>
          <CardContent className="px-0">
            <Table className="min-w-[430px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="px-4">Username</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden lg:table-cell">Created</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.users.users.map((u) => (
                  <TableRow
                    key={u.id}
                    data-state={selected === u.id ? "selected" : undefined}
                    onClick={() => setSelected(u.id)}
                    className="h-14 cursor-pointer"
                  >
                    <TableCell className="px-4">
                      <button
                        className="flex items-center gap-3 text-left font-medium"
                        onClick={() => setSelected(u.id)}
                      >
                        <Avatar>
                          <AvatarFallback>{u.username.slice(0, 2).toUpperCase()}</AvatarFallback>
                        </Avatar>
                        {u.username}
                      </button>
                    </TableCell>
                    <TableCell className="capitalize">{u.role}</TableCell>
                    <TableCell>
                      <Badge variant={u.disabledAt ? "outline" : "secondary"}>
                        {u.disabledAt ? "Disabled" : "Active"}
                      </Badge>
                    </TableCell>
                    <TableCell className="hidden lg:table-cell text-muted-foreground">
                      {formatDate(u.createdAt)}
                    </TableCell>
                    <TableCell>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`Actions for ${u.username}`}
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
                              disabled={
                                u.role === "admin" &&
                                !u.disabledAt &&
                                state.users.users.filter((x) => x.role === "admin" && !x.disabledAt)
                                  .length <= 1
                              }
                              onSelect={() => toggleUser(u)}
                            >
                              {u.disabledAt ? "Enable" : "Disable"} user
                            </DropdownMenuItem>
                          </DropdownMenuGroup>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        {user && (
          <UserDetails
            key={user.id}
            user={user}
            onClose={() => setSelected(null)}
            toggleUser={() => toggleUser(user)}
          />
        )}
      </div>
      <Dialog open={create} onOpenChange={setCreate}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create user</DialogTitle>
            <DialogDescription>
              Create an example ordinary user. No real password or account is created.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(username) ||
                state.users.users.some((x) => x.username === username)
              ) {
                setError("Choose a unique valid lowercase username.");
                return;
              }
              const id = crypto.randomUUID(),
                now = new Date().toISOString();
              const u: User = { id, username, role: "user", createdAt: now, disabledAt: null };
              const r: Resource = {
                id: `r-${username}`,
                parentId: null,
                name: username,
                path: `/${username}`,
                kind: "directory",
                size: 0,
                contentType: null,
                modifiedAt: now,
                createdAt: now,
                etag: `"mock-${id}"`,
                permission: "write",
              };
              update({
                ...state,
                users: { ...state.users, users: [...state.users.users, u] },
                resources: [...state.resources, r],
              });
              setSelected(id);
              setCreate(false);
              toast.success("Mock user created");
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="username">Username</FieldLabel>
                <Input
                  id="username"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="off"
                />
                {error && <FieldDescription role="alert">{error}</FieldDescription>}
              </Field>
              <Field>
                <FieldLabel>Role</FieldLabel>
                <Badge variant="secondary">User</Badge>
                <FieldDescription>New accounts are ordinary users by default.</FieldDescription>
              </Field>
            </FieldGroup>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreate(false)}>
                Cancel
              </Button>
              <Button type="submit">Create user</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
function UserDetails({
  user,
  onClose,
  toggleUser,
}: {
  user: User;
  onClose: () => void;
  toggleUser: () => void;
}) {
  const { state, update } = useMock(),
    used = usage(state, user);
  const grants = state.grants.grants.filter((g) => g.userId === user.id),
    credentials = state.credentials.credentials.filter((c) => c.userId === user.id);
  const [quota, setQuota] = useState(
    used.quotaBytes === null ? "" : String(used.quotaBytes / 1024 ** 3),
  );
  return (
    <Card className="workspace-panel min-w-0">
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <Avatar className="size-10">
              <AvatarFallback>{user.username.slice(0, 2).toUpperCase()}</AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <CardTitle className="truncate capitalize">{user.username}</CardTitle>
              <CardDescription className="capitalize">
                {user.role} · {user.disabledAt ? "Disabled" : "Active"}
              </CardDescription>
            </div>
          </div>
          <Button variant="ghost" size="icon" aria-label="Close user details" onClick={onClose}>
            <X />
          </Button>
        </div>
      </CardHeader>
      <CardContent>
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
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Files owned</dt>
                <dd>{used.fileCount}</dd>
              </div>
            </dl>
            <Separator />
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
                const n = quota === "" ? null : Number(quota) * 1024 ** 3;
                if (n !== null && (!Number.isSafeInteger(n) || n < 0)) {
                  toast.error("Enter a valid quota.");
                  return;
                }
                update({ ...state, quotas: { ...state.quotas, [user.id]: n } });
                toast.success("Mock quota updated");
              }}
            >
              <Field>
                <FieldLabel htmlFor="quota">Quota (GB)</FieldLabel>
                <div className="flex gap-2">
                  <Input
                    id="quota"
                    type="number"
                    step="0.25"
                    min="0"
                    placeholder="Unlimited"
                    value={quota}
                    onChange={(e) => setQuota(e.target.value)}
                  />
                  <Button variant="outline" type="submit">
                    Save
                  </Button>
                </div>
                <FieldDescription>Leave blank for unlimited.</FieldDescription>
              </Field>
            </form>
            <Separator />
            <Button
              variant="outline"
              disabled={
                user.role === "admin" &&
                !user.disabledAt &&
                state.users.users.filter((x) => x.role === "admin" && !x.disabledAt).length <= 1
              }
              onClick={toggleUser}
            >
              {user.disabledAt ? "Enable" : "Disable"} user
            </Button>
          </TabsContent>
          <TabsContent value="grants" className="flex flex-col gap-3 pt-4">
            <p className="text-xs text-muted-foreground">
              Authorized directories in addition to the user's own space.
            </p>
            {grants.length === 0 && (
              <p className="text-sm text-muted-foreground">No directory grants.</p>
            )}
            {grants.map((g) => (
              <div key={g.id} className="flex items-start gap-2">
                <FolderKey className="size-4 shrink-0 mt-1" />
                <div className="flex-1 min-w-0">
                  <p className="break-words text-sm font-medium">{g.path ?? g.resourceId}</p>
                  <p className="text-xs text-muted-foreground">
                    {g.permission === "read" ? "Read only" : "Read & write"}
                  </p>
                </div>
                <Badge variant="outline">{g.revokedAt ? "Revoked" : "Granted"}</Badge>
              </div>
            ))}
            <Separator />
            <p className="text-xs text-muted-foreground">
              Grant editing will be connected to the API later.
            </p>
          </TabsContent>
          <TabsContent value="devices" className="flex flex-col gap-3 pt-4">
            <p className="text-xs text-muted-foreground">
              Device credentials (secrets are never returned in lists).
            </p>
            {credentials.length === 0 && (
              <p className="text-sm text-muted-foreground">No devices.</p>
            )}
            {credentials.map((c) => (
              <div key={c.id} className="flex items-start gap-2">
                <Laptop className="size-4 shrink-0 mt-1" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{c.label}</p>
                  <p className="text-xs text-muted-foreground">
                    {c.scope} · {c.permission}
                  </p>
                </div>
                <Badge variant="secondary">{c.active ? "Active" : "Revoked"}</Badge>
              </div>
            ))}
            <Separator />
            <p className="text-xs text-muted-foreground">
              New credential generation is not connected in this prototype.
            </p>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
