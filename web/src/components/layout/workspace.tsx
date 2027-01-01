import { useExpandedSidebar } from "@/hooks/use-workspace-layout";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  ChevronDown,
  Cloud,
  FolderOpen,
  Globe,
  HardDrive,
  Monitor,
  Moon,
  Sun,
  Users,
  LogOut,
  ShieldCheck,
  ChevronRight,
} from "lucide-react";
import { useTheme } from "@/lib/theme";
import { useEffect, useState, lazy, Suspense, type CSSProperties } from "react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Progress } from "@/components/ui/progress";
import { useSession } from "@/lib/api/session";
import { api, expectData, errorMessage } from "@/lib/api/client";
import { useQuery } from "@tanstack/react-query";
import { formatBytes } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";
import { AppLinks } from "@/components/layout/app-links";
const AccountDialog = lazy(() =>
  import("@/features/account/account").then((m) => ({ default: m.AccountDialog })),
);
import { toast } from "sonner";

export function Workspace() {
  const expanded = useExpandedSidebar();
  const [preferences, setPreferences] = useState<{ desktop?: boolean; tablet?: boolean }>({});
  const mode = expanded ? "desktop" : "tablet";
  return (
    <SidebarProvider
      open={preferences[mode] ?? expanded}
      onOpenChange={(open) => setPreferences((prev) => ({ ...prev, [mode]: open }))}
      className="p-4 lg:p-6"
      style={{ "--sidebar-width": "14rem", "--sidebar-width-icon": "4rem" } as CSSProperties}
    >
      <WorkspaceContent />
    </SidebarProvider>
  );
}
function WorkspaceContent() {
  const { session, logout } = useSession();
  const { setOpenMobile } = useSidebar();
  const { resolvedTheme: theme, setTheme } = useTheme();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const pageName =
    pathname === "/users"
      ? "Users"
      : pathname === "/system"
        ? "System"
        : pathname === "/public"
          ? "Public"
          : "Files";
  useEffect(() => {
    document.title = `Davora | ${pageName}`;
  }, [pageName]);
  const [account, setAccount] = useState(false);
  const usageQuery = useQuery({
    queryKey: ["session", session.id, "usage"],
    queryFn: async ({ signal }) => expectData(await api.GET("/usage", { signal })).usage,
  });
  const used = usageQuery.data;
  const [signingOut, setSigningOut] = useState(false);
  const nav = [
    { to: "/files" as const, label: "Files", icon: FolderOpen, show: true },
    { to: "/users" as const, label: "Users", icon: Users, show: session.capabilities.manageUsers },
    {
      to: "/public" as const,
      label: "Public",
      icon: Globe,
      show: session.capabilities.managePublic,
    },
    {
      to: "/system" as const,
      label: "System",
      icon: Activity,
      show: session.capabilities.manageSystem,
    },
  ];
  return (
    <>
      <a
        href="#workspace"
        className="sr-only focus:not-sr-only focus:fixed focus:z-50 focus:rounded-lg focus:bg-card focus:p-3"
      >
        Skip to content
      </a>
      <Sidebar
        variant="floating"
        collapsible="icon"
        className="inset-y-4 h-auto data-[side=left]:left-4 lg:inset-y-6 lg:data-[side=left]:left-6"
      >
        <SidebarHeader className="px-3 pt-4 pb-4 group-data-[collapsible=icon]:px-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton size="lg" asChild>
                <Link
                  aria-label="Davora"
                  to="/files"
                  search={{}}
                  onClick={() => setOpenMobile(false)}
                >
                  <span className="grid size-8 place-items-center rounded-lg bg-primary text-primary-foreground">
                    <Cloud className="size-5" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-lg font-semibold tracking-tight leading-5">Davora</span>
                    <span className="text-xs text-muted-foreground">File workspace</span>
                  </span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>Workspace</SidebarGroupLabel>
            <SidebarMenu className="gap-2 group-data-[collapsible=icon]:items-center">
              {nav
                .filter((n) => n.show)
                .map((n) => (
                  <SidebarMenuItem key={n.to}>
                    <SidebarMenuButton
                      asChild
                      isActive={pathname === n.to || pathname.startsWith(n.to + "/")}
                      className="h-10 rounded-lg transition-colors duration-150 data-[active=false]:hover:bg-sidebar-accent/60 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-0 [&>svg:first-child]:size-5!"
                    >
                      <Link
                        aria-label={n.label}
                        to={n.to}
                        search={{}}
                        onClick={() => setOpenMobile(false)}
                      >
                        <n.icon />
                        <span className="group-data-[collapsible=icon]:group-hover/menu-button:block! group-data-[collapsible=icon]:group-focus-visible/menu-button:block! group-data-[collapsible=icon]:w-11 group-data-[collapsible=icon]:text-center group-data-[collapsible=icon]:text-[11px] group-data-[collapsible=icon]:leading-3">
                          {n.label}
                        </span>
                        {pathname === n.to && <ChevronRight className="ml-auto" />}
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
            </SidebarMenu>
          </SidebarGroup>
          <AppLinks onNavigate={() => setOpenMobile(false)} />
        </SidebarContent>
        <SidebarFooter className="gap-4 p-3 group-data-[collapsible=icon]:px-2">
          <section
            className="group-data-[collapsible=icon]:hidden rounded-xl bg-muted/50 p-3"
            aria-label="Your storage usage"
          >
            <div className="flex items-center gap-2 font-medium text-xs">
              <HardDrive className="size-4" />
              Storage
            </div>
            <div className="mt-2 text-sm font-semibold tabular-nums">
              {usageQuery.isPending ? (
                <Skeleton className="h-4 w-24" />
              ) : usageQuery.isError || !used ? (
                <span className="text-xs text-muted-foreground">Usage unavailable</span>
              ) : (
                <>
                  {formatBytes(used.usedBytes)}{" "}
                  <span className="text-xs text-muted-foreground font-normal">
                    {used.quotaBytes === null ? "used" : `of ${formatBytes(used.quotaBytes)}`}
                  </span>
                </>
              )}
            </div>
            {used && !usageQuery.isError && used.quotaBytes !== null && (
              <Progress
                className="mt-2 h-1.5"
                value={Math.min(100, (used.usedBytes / Math.max(1, used.quotaBytes)) * 100)}
              />
            )}
          </section>
          <SidebarMenu>
            <SidebarMenuItem>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <SidebarMenuButton
                    size="lg"
                    tooltip="Account"
                    aria-label={`Account: ${session.username}`}
                  >
                    <Avatar className="size-8">
                      <AvatarFallback className="font-semibold">
                        {session.username.slice(0, 2).toUpperCase()}
                      </AvatarFallback>
                    </Avatar>
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="font-medium capitalize truncate">{session.username}</span>
                      <span className="text-xs text-muted-foreground">
                        {session.role === "admin" ? "Administrator" : "Member"}
                      </span>
                    </span>
                    <ChevronDown className="ml-auto" />
                  </SidebarMenuButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start" className="min-w-48">
                  <DropdownMenuGroup>
                    <DropdownMenuItem onSelect={() => setAccount(true)}>
                      <ShieldCheck />
                      Account & WebDAV
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => setTheme(theme === "dark" ? "light" : "dark")}
                    >
                      {theme === "dark" ? <Sun /> : <Moon />}Toggle theme
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setTheme("system")}>
                      <Monitor />
                      System theme
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuItem
                      disabled={signingOut}
                      onSelect={async () => {
                        setSigningOut(true);
                        try {
                          await logout();
                        } catch (e) {
                          toast.error(errorMessage(e));
                        } finally {
                          setSigningOut(false);
                        }
                      }}
                    >
                      <LogOut />
                      Sign out
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <main id="workspace" tabIndex={-1} className="flex min-w-0 flex-1 flex-col gap-5 md:pl-6">
        <header className="flex items-center justify-between gap-4 min-h-10 border-b border-border pb-3">
          <div className="flex items-center gap-3 min-w-0">
            <SidebarTrigger />
            <span className="text-sm text-muted-foreground hidden sm:inline">Workspace</span>
            <ChevronRight className="size-3 text-muted-foreground hidden sm:block" />
            <span className="text-sm font-medium">{pageName}</span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Toggle theme"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun /> : <Moon />}
            </Button>
          </div>
        </header>
        <Outlet />
      </main>
      {account && (
        <Suspense fallback={null}>
          <AccountDialog open={account} onOpenChange={setAccount} />
        </Suspense>
      )}
    </>
  );
}
