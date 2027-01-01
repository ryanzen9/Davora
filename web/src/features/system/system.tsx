import {
  Activity,
  Database,
  HardDrive,
  Users,
  Files,
  CircleCheck,
  CircleAlert,
  Server,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "@/lib/api/client";
import { useSession } from "@/lib/api/session";
import { formatBytes, formatDateTime } from "@/lib/format";
import type { SystemStatus } from "@/lib/api/types";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { auditPageKey, fetchAuditPage, fetchSystemStatus, systemStatusKey } from "./system-api";

function ErrorNotice({
  error,
  retry,
  pending,
}: {
  error: unknown;
  retry: () => void;
  pending: boolean;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
    >
      <p className="text-sm text-destructive flex items-center gap-2">
        <CircleAlert className="size-4 shrink-0" />
        {errorMessage(error)}
      </p>
      <Button variant="outline" size="sm" onClick={retry} disabled={pending}>
        Retry
      </Button>
    </div>
  );
}

function HealthCards({ status }: { status: SystemStatus | undefined }) {
  const totals = status?.totals;
  const metrics = [
    {
      label: "System status",
      value: status ? (
        <span
          className={
            status.status === "ok"
              ? "inline-flex max-w-full flex-wrap items-center gap-1.5 @min-[22rem]/workspace:gap-2 text-primary"
              : "inline-flex max-w-full flex-wrap items-center gap-1.5 @min-[22rem]/workspace:gap-2 text-destructive"
          }
        >
          {status.status === "ok" ? (
            <CircleCheck className="size-4 @min-[22rem]/workspace:size-5 shrink-0" />
          ) : (
            <CircleAlert className="size-4 @min-[22rem]/workspace:size-5 shrink-0" />
          )}
          <span>{status.status === "ok" ? "Operational" : "Degraded"}</span>
        </span>
      ) : (
        "—"
      ),
      detail: status ? "Storage availability" : "Unavailable",
      icon: Activity,
    },
    {
      label: "Users",
      value: totals?.users ?? "—",
      detail: totals ? `${totals.activeUsers} active` : "Unavailable",
      icon: Users,
    },
    {
      label: "Files",
      value: totals?.fileCount ?? "—",
      detail: totals ? "Logical file count" : "Unavailable",
      icon: Files,
    },
    {
      label: "Storage used",
      value: totals ? formatBytes(totals.usedBytes) : "—",
      detail: totals ? "Logical content size" : "Unavailable",
      icon: HardDrive,
    },
  ];
  return (
    <>
      <div className="grid grid-cols-2 @min-[52rem]/workspace:grid-cols-4 gap-4">
        {metrics.map((m) => (
          <Card key={m.label}>
            <CardHeader>
              <div className="flex justify-between items-center gap-2">
                <CardDescription>{m.label}</CardDescription>
                <m.icon className="size-4 text-primary shrink-0" />
              </div>
            </CardHeader>
            <CardContent>
              <p className="text-[0.9375rem] @min-[22rem]/workspace:text-xl @min-[30rem]/workspace:text-2xl font-semibold tracking-tight tabular-nums break-words">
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
                value: status?.storage.metadata,
                icon: Database,
              },
              {
                label: "R2 content",
                detail: "File object storage",
                value: status?.storage.content,
                icon: HardDrive,
              },
            ].map((s) => (
              <div key={s.label} className="flex items-center gap-3">
                <span className="size-10 grid place-items-center rounded-lg bg-accent text-accent-foreground shrink-0">
                  <s.icon className="size-5" />
                </span>
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm">{s.label}</p>
                  <p className="text-xs text-muted-foreground">{s.detail}</p>
                </div>
                <Badge
                  variant={
                    s.value === "ok"
                      ? "accent"
                      : s.value === "unavailable"
                        ? "destructive"
                        : "outline"
                  }
                  className="gap-1"
                >
                  {s.value === "ok" ? (
                    <CircleCheck />
                  ) : s.value === "unavailable" ? (
                    <CircleAlert />
                  ) : null}
                  {s.value === "ok"
                    ? "Available"
                    : s.value === "unavailable"
                      ? "Unavailable"
                      : "Unknown"}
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
              <span className="grid size-10 place-items-center rounded-lg bg-accent text-accent-foreground shrink-0">
                <Server className="size-5" />
              </span>
              <div className="flex-1">
                <p className="font-medium">Management API</p>
                <p className="text-xs text-muted-foreground">Contract version</p>
              </div>
              <Badge variant="secondary">{status?.apiVersion ?? "—"}</Badge>
            </div>
            <div className="flex justify-between gap-2 text-sm">
              <span className="text-muted-foreground">Initialized</span>
              <span>
                {totals === undefined || totals === null
                  ? "Unknown"
                  : totals.initialized === 1
                    ? "Yes"
                    : "No"}
              </span>
            </div>
            <div className="flex justify-between gap-2 text-sm">
              <span className="text-muted-foreground">API status</span>
              <Badge variant={status ? "accent" : "outline"} className="gap-1">
                {status && <CircleCheck />}
                {status ? "Responding" : "Unknown"}
              </Badge>
            </div>
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function HealthSkeletons() {
  return (
    <div role="status" aria-label="Loading system health" className="flex flex-col gap-4">
      <div className="grid grid-cols-2 @min-[52rem]/workspace:grid-cols-4 gap-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Card key={i}>
            <CardHeader>
              <Skeleton className="h-4 w-24" />
            </CardHeader>
            <CardContent className="flex flex-col gap-2">
              <Skeleton className="h-7 w-28 max-w-full" />
              <Skeleton className="h-3 w-20" />
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-52" />
        <Skeleton className="h-52" />
      </div>
    </div>
  );
}

export function SystemPage() {
  const { session } = useSession();
  if (!session.capabilities.manageSystem) {
    return (
      <p role="alert" className="text-sm text-muted-foreground">
        You do not have permission to view system status.
      </p>
    );
  }
  return <SystemWorkspace key={session.id} sessionId={session.id} />;
}

function SystemWorkspace({ sessionId }: { sessionId: string }) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1] ?? null;
  const health = useQuery({
    queryKey: systemStatusKey(sessionId),
    queryFn: ({ signal }) => fetchSystemStatus(signal),
    refetchInterval: 30_000,
  });
  const audit = useQuery({
    queryKey: auditPageKey(sessionId, cursor),
    queryFn: ({ signal }) => fetchAuditPage(cursor, signal),
  });
  const refreshing = health.isFetching || audit.isFetching;
  const page = audit.data;
  return (
    <section className="@container/workspace flex flex-col gap-5 min-w-0">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">System</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Service health, storage and recent activity.
          </p>
        </div>
        <Button
          variant="outline"
          disabled={refreshing}
          onClick={() => {
            void health.refetch();
            void audit.refetch();
          }}
        >
          <RefreshCw
            data-icon="inline-start"
            className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined}
          />
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
      {health.isPending ? (
        <HealthSkeletons />
      ) : (
        <>
          {health.isError && (
            <ErrorNotice
              error={health.error}
              retry={() => void health.refetch()}
              pending={health.isFetching}
            />
          )}
          <HealthCards status={health.isError ? undefined : health.data} />
        </>
      )}
      <Card className="workspace-panel min-w-0">
        <CardHeader>
          <CardTitle>Audit log</CardTitle>
          <CardDescription>Recorded management events, newest first.</CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {audit.isError ? (
            <div className="px-4">
              <ErrorNotice
                error={audit.error}
                retry={() => void audit.refetch()}
                pending={audit.isFetching}
              />
            </div>
          ) : (
            <Table className="audit-table" aria-label="Audit events">
              <TableHeader>
                <TableRow>
                  <TableHead className="px-4">Time (UTC)</TableHead>
                  <TableHead>Actor ID</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Object</TableHead>
                  <TableHead>Subject ID</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {audit.isPending ? (
                  Array.from({ length: 5 }, (_, i) => (
                    <TableRow key={i} className="h-12" aria-label="Loading audit events">
                      {Array.from({ length: 5 }, (_, j) => (
                        <TableCell key={j} className={j === 0 ? "px-4" : undefined}>
                          <Skeleton className="h-4 w-20" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : page?.events.length ? (
                  page.events.map((event) => (
                    <TableRow key={event.id} className="h-12">
                      <TableCell
                        data-label="Time (UTC)"
                        className="px-4 text-muted-foreground"
                        title={event.createdAt}
                      >
                        {formatDateTime(event.createdAt)}
                      </TableCell>
                      <TableCell data-label="Actor ID">
                        <Id value={event.actorId} />
                      </TableCell>
                      <TableCell data-label="Event">
                        <Badge
                          className="h-auto min-h-5 max-w-full whitespace-normal break-all"
                          variant="secondary"
                        >
                          {event.kind}
                        </Badge>
                      </TableCell>
                      <TableCell data-label="Object" className="capitalize">
                        {event.subjectType}
                      </TableCell>
                      <TableCell data-label="Subject ID">
                        <Id value={event.subjectId} />
                        {event.subjectUserId && event.subjectUserId !== event.subjectId && (
                          <p
                            className="text-xs text-muted-foreground mt-1"
                            title={event.subjectUserId}
                          >
                            User: <Id value={event.subjectUserId} />
                          </p>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={5} className="px-4 py-10 text-center text-muted-foreground">
                      No audit events on this page.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between border-t px-4 pt-4 text-sm text-muted-foreground gap-3">
            <span>
              Page {cursors.length}
              {page && !audit.isError ? ` · ${page.events.length} events` : ""}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={cursors.length === 1 || audit.isFetching}
                onClick={() =>
                  setCursors((current) => (current.length > 1 ? current.slice(0, -1) : current))
                }
              >
                <ChevronLeft data-icon="inline-start" /> Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={audit.isFetching || audit.isError || !page?.nextCursor}
                onClick={() => {
                  if (page?.nextCursor)
                    setCursors((current) =>
                      current.at(-1) === cursor ? [...current, page.nextCursor] : current,
                    );
                }}
              >
                Next <ChevronRight data-icon="inline-end" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

function Id({ value }: { value: string | null }) {
  return value === null ? (
    <span className="text-muted-foreground">—</span>
  ) : (
    <span className="font-mono text-xs whitespace-normal break-all" title={value}>
      {value}
    </span>
  );
}
