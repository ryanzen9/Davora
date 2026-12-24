import {
  Activity,
  Database,
  HardDrive,
  Users,
  Files,
  CircleCheck,
  Server,
  RefreshCw,
} from "lucide-react";
import { useMock } from "@/lib/api/mock-context";
import { formatBytes, formatDate, systemStatus } from "@/lib/api/mock";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toast } from "sonner";
export function SystemPage() {
  const { state } = useMock(),
    status = systemStatus(state),
    totals = status.totals;
  const metrics = [
    {
      label: "System status",
      value: status.status === "ok" ? "Operational" : "Degraded",
      detail: "Mock health response",
      icon: Activity,
    },
    {
      label: "Users",
      value: totals?.users ?? "—",
      detail: `${totals?.activeUsers ?? "—"} active`,
      icon: Users,
    },
    { label: "Files", value: totals?.fileCount ?? "—", detail: "Logical file count", icon: Files },
    {
      label: "Storage used",
      value: totals ? formatBytes(totals.usedBytes) : "—",
      detail: "Logical content size",
      icon: HardDrive,
    },
  ];
  return (
    <section className="flex flex-col gap-6 min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">System</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Service health, storage and recent activity.
          </p>
        </div>
        <Button variant="outline" onClick={() => toast.info("Mock health response refreshed")}>
          <RefreshCw data-icon="inline-start" />
          Refresh
        </Button>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        {metrics.map((m) => (
          <Card key={m.label} className="workspace-panel">
            <CardHeader>
              <div className="flex justify-between items-center gap-2">
                <CardDescription>{m.label}</CardDescription>
                <m.icon className="size-4 text-muted-foreground shrink-0" />
              </div>
            </CardHeader>
            <CardContent>
              <p className="text-xl md:text-2xl font-semibold tracking-tight tabular-nums break-words">
                {m.value}
              </p>
              <p className="text-xs text-muted-foreground mt-1">{m.detail}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-[1fr_1fr]">
        <Card className="workspace-panel">
          <CardHeader>
            <CardTitle>Storage services</CardTitle>
            <CardDescription>Metadata and file content availability</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {[
              {
                label: "D1 metadata",
                detail: "Directory and account records",
                value: status.storage.metadata,
                icon: Database,
              },
              {
                label: "R2 content",
                detail: "File object storage",
                value: status.storage.content,
                icon: HardDrive,
              },
            ].map((s) => (
              <div key={s.label} className="flex items-center gap-3">
                <span className="size-10 grid place-items-center rounded-lg bg-muted">
                  <s.icon className="size-5" />
                </span>
                <div className="flex-1">
                  <p className="font-medium text-sm">{s.label}</p>
                  <p className="text-xs text-muted-foreground">{s.detail}</p>
                </div>
                <Badge variant="outline" className="gap-1">
                  <CircleCheck className="size-3" />
                  {s.value === "ok" ? "Available" : "Unavailable"}
                </Badge>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card className="workspace-panel">
          <CardHeader>
            <CardTitle>Instance</CardTitle>
            <CardDescription>Management API configuration</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-lg bg-muted">
                <Server className="size-5" />
              </span>
              <div className="flex-1">
                <p className="font-medium">Management API</p>
                <p className="text-xs text-muted-foreground">Contract version</p>
              </div>
              <Badge variant="secondary">{status.apiVersion}</Badge>
            </div>
            <div className="flex justify-between gap-2 text-sm">
              <span className="text-muted-foreground">Initialized</span>
              <span>{totals?.initialized === 1 ? "Yes" : "No"}</span>
            </div>
            <div className="flex justify-between gap-2 text-sm">
              <span className="text-muted-foreground">Environment</span>
              <Badge variant="outline">Mock preview</Badge>
            </div>
          </CardContent>
        </Card>
      </div>
      <Card className="workspace-panel min-w-0">
        <CardHeader>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>Example events matching the management API contract.</CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          <Table className="min-w-[600px]">
            <TableHeader>
              <TableRow>
                <TableHead className="px-4">Time (UTC)</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Object</TableHead>
                <TableHead>Subject</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {state.audit.events.map((e) => (
                <TableRow key={e.id} className="h-12">
                  <TableCell className="px-4 text-muted-foreground">
                    {formatDate(e.createdAt)}
                  </TableCell>
                  <TableCell>
                    {state.users.users.find((u) => u.id === e.actorId)?.username ?? "Unknown"}
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary">{e.kind}</Badge>
                  </TableCell>
                  <TableCell className="capitalize">{e.subjectType}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {state.users.users.find((u) => u.id === e.subjectUserId)?.username ??
                      e.subjectId ??
                      "—"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </section>
  );
}
