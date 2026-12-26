import React, { Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  RouterProvider,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider, useTheme } from "@/lib/theme";
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Toaster } from "@/components/ui/sonner";
import { Workspace } from "@/components/layout/workspace";
import { useSession } from "@/lib/api/session";
import { AuthGate } from "@/features/auth/auth-gate";
import type { Category } from "@/lib/api/types";
const FilesPage = lazy(() =>
  import("@/features/files/files").then((m) => ({ default: m.FilesPage })),
);
const UsersPage = lazy(() =>
  import("@/features/users/users").then((m) => ({ default: m.UsersPage })),
);
const SystemPage = lazy(() =>
  import("@/features/system/system").then((m) => ({ default: m.SystemPage })),
);
const PublicPage = lazy(() =>
  import("@/features/public/public-files").then((m) => ({ default: m.PublicPage })),
);
function PageSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-label="Loading page">
      <Skeleton className="h-12 w-1/3" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-80 w-full" />
    </div>
  );
}
function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  return <Toaster theme={resolvedTheme} />;
}
import "./index.css";
const rootRoute = createRootRoute({ component: Workspace });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: () => <Navigate to="/files" search={{}} replace />,
});
const filesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/files",
  validateSearch: (search: Record<string, unknown>): { folder?: string; category?: Category } => ({
    folder: typeof search.folder === "string" ? search.folder : undefined,
    category: ["images", "videos", "documents", "other"].includes(String(search.category))
      ? (search.category as Category)
      : undefined,
  }),
  component: () => (
    <Suspense fallback={<PageSkeleton />}>
      <FilesPage />
    </Suspense>
  ),
});
const usersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/users",
  component: () => {
    const { session } = useSession();
    return session.capabilities.manageUsers ? (
      <Suspense fallback={<PageSkeleton />}>
        <UsersPage />
      </Suspense>
    ) : (
      <Navigate to="/files" search={{}} replace />
    );
  },
});
const systemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/system",
  component: () => {
    const { session } = useSession();
    return session.capabilities.manageSystem ? (
      <Suspense fallback={<PageSkeleton />}>
        <SystemPage />
      </Suspense>
    ) : (
      <Navigate to="/files" search={{}} replace />
    );
  },
});
const publicRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/public",
  component: () => {
    const { session } = useSession();
    return session.capabilities.managePublic ? (
      <Suspense fallback={<PageSkeleton />}>
        <PublicPage />
      </Suspense>
    ) : (
      <Navigate to="/files" search={{}} replace />
    );
  },
});
const router = createRouter({
  routeTree: rootRoute.addChildren([indexRoute, filesRoute, usersRoute, systemRoute, publicRoute]),
  defaultNotFoundComponent: () => <Navigate to="/files" search={{}} replace />,
});
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 10_000, gcTime: 60_000 } },
});
createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AuthGate>
            <RouterProvider router={router} />
          </AuthGate>
          <ThemedToaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </React.StrictMode>,
);
