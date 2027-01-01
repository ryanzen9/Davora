import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Cloud, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { SessionProvider } from "@/lib/api/session";
import { api, ApiError, errorMessage, expectData, expectOk } from "@/lib/api/client";
import type { SessionUser } from "@/lib/api/types";
import { useTheme } from "@/lib/theme";

export function AuthGate({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<"checking" | "setup" | "login" | "failed" | "ready">(
    "checking",
  );
  const [session, setSession] = useState<SessionUser | null>(null);
  const [failure, setFailure] = useState("");
  const generation = useRef(0);
  const clearSession = useCallback(() => {
    ++generation.current;
    setSession(null);
    setPhase("login");
    void queryClient.cancelQueries();
    queryClient.clear();
  }, [queryClient]);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const sequence = ++generation.current;
      setPhase("checking");
      setFailure("");
      try {
        const status = expectData(await api.GET("/setup/status", { signal }));
        if (sequence !== generation.current) return;
        if (!status.initialized) {
          setSession(null);
          setPhase("setup");
          return;
        }
        const me = await api.GET("/auth/me", { signal });
        if (sequence !== generation.current) return;
        if (me.response.status === 401) {
          clearSession();
          return;
        }
        setSession(expectData(me).user);
        setPhase("ready");
      } catch (error) {
        if (sequence === generation.current && !signal?.aborted) {
          setFailure(errorMessage(error));
          setPhase("failed");
        }
      }
    },
    [clearSession],
  );
  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    return () => {
      abort.abort();
      ++generation.current;
    };
  }, [load]);
  useEffect(() => {
    if (!session) return;
    window.addEventListener("davora:session-expired", clearSession);
    let pending = false,
      disposed = false;
    const revalidate = async () => {
      if (pending || disposed) return;
      pending = true;
      try {
        const result = await api.GET("/auth/me");
        if (disposed) return;
        if (result.response.status === 401) {
          clearSession();
          return;
        }
        const current = expectData(result).user;
        if (current.id !== session.id) {
          clearSession();
          return;
        }
        if (
          current.role !== session.role ||
          JSON.stringify(current.capabilities) !== JSON.stringify(session.capabilities)
        ) {
          void queryClient.cancelQueries();
          queryClient.clear();
          setSession(current);
        }
      } catch {
        /* Existing API requests still enforce authorization. A transient network failure is not a logout. */
      } finally {
        pending = false;
      }
    };
    window.addEventListener("focus", revalidate);
    return () => {
      disposed = true;
      window.removeEventListener("davora:session-expired", clearSession);
      window.removeEventListener("focus", revalidate);
    };
  }, [session, clearSession, queryClient]);
  useEffect(() => {
    if (phase !== "ready")
      document.title = phase === "setup" ? "Davora | Setup" : "Davora | Sign in";
  }, [phase]);
  async function authenticate(username: string, password: string) {
    try {
      const result =
        phase === "setup"
          ? await api.POST("/setup", {
              params: { header: { Origin: window.location.origin } },
              body: { username, password },
            })
          : await api.POST("/auth/login", {
              params: { header: { Origin: window.location.origin } },
              body: { username, password },
            });
      const user = expectData(result).user;
      // Confirm the secure session cookie is accepted, not merely the response payload.
      const me = expectData(await api.GET("/auth/me")).user;
      if (me.id !== user.id) throw new Error("Session could not be verified.");
      await queryClient.cancelQueries();
      queryClient.clear();
      // A newly authenticated identity starts a fresh router/query instance.
      // Reset the route with real document navigation, avoiding stale search
      // state or waiting on a router adapter that was unmounted at sign-out.
      window.location.replace("/files");
    } catch (error) {
      if (phase === "setup" && error instanceof ApiError && error.status === 409) void load();
      throw error;
    }
  }
  async function logout() {
    const result = await api.POST("/auth/logout", {
      params: { header: { Origin: window.location.origin } },
    });
    if (result.response.status !== 401) expectOk(result);
    clearSession();
  }
  if (phase === "ready" && session)
    return (
      <SessionProvider value={{ session, logout, invalidateSession: clearSession }}>
        {children}
      </SessionProvider>
    );
  if (phase === "checking")
    return (
      <AuthShell>
        <Card className="w-full max-w-sm workspace-panel">
          <CardHeader>
            <Skeleton className="h-6 w-36" />
            <Skeleton className="h-4 w-full" />
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </CardContent>
        </Card>
      </AuthShell>
    );
  if (phase === "failed")
    return (
      <AuthShell>
        <Card className="w-full max-w-sm workspace-panel">
          <CardHeader>
            <CardTitle className="text-xl">Unable to connect</CardTitle>
            <CardDescription>{failure}</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => void load()} className="w-full min-h-11">
              Retry
            </Button>
          </CardContent>
        </Card>
      </AuthShell>
    );
  return (
    <AuthShell>
      <AuthForm key={phase} setup={phase === "setup"} authenticate={authenticate} />
    </AuthShell>
  );
}
function AuthShell({ children }: { children: ReactNode }) {
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <main className="auth-shell relative flex min-h-svh items-center justify-center px-5 py-16">
      <Button
        className="absolute top-5 right-5"
        variant="ghost"
        size="icon"
        aria-label="Toggle theme"
        onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
      >
        {resolvedTheme === "dark" ? <Sun /> : <Moon />}
      </Button>
      <div className="flex w-full max-w-sm flex-col items-center gap-6">
        <div className="flex items-center gap-2">
          <span className="grid size-10 place-items-center rounded-xl bg-primary text-primary-foreground">
            <Cloud className="size-6" />
          </span>
          <span className="text-2xl font-semibold tracking-tight">Davora</span>
        </div>
        {children}
        <p className="text-xs text-muted-foreground">Davora · WebDAV workspace</p>
      </div>
    </main>
  );
}
function AuthForm({
  setup,
  authenticate,
}: {
  setup: boolean;
  authenticate: (username: string, password: string) => Promise<void>;
}) {
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState(""),
    [confirm, setConfirm] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [invalid, setInvalid] = useState("");
  function rejectField(id: string, message: string) {
    setInvalid(id);
    setError(message);
    requestAnimationFrame(() => document.getElementById(id)?.focus());
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError("");
    setInvalid("");
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(username.trim())) {
      rejectField("username", "Enter a valid lowercase username.");
      return;
    }
    if (setup && password !== confirm) {
      rejectField("confirm-password", "Passwords do not match.");
      return;
    }
    if (new TextEncoder().encode(password).length > 256) {
      rejectField("password", "Password must not exceed 256 UTF-8 bytes.");
      return;
    }
    setBusy(true);
    try {
      await authenticate(username.trim(), password);
      setPassword("");
      setConfirm("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="w-full workspace-panel">
      <CardHeader>
        <CardTitle className="text-xl">
          {setup ? "Set up your workspace" : "Welcome back"}
        </CardTitle>
        <CardDescription>
          {setup ? "Create the first administrator account." : "Sign in to access your files."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-5"
          onSubmit={submit}
          onChange={() => {
            setError("");
            setInvalid("");
          }}
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="username">Username</FieldLabel>
              <Input
                aria-invalid={invalid === "username"}
                aria-describedby={invalid === "username" ? "auth-error" : undefined}
                id="username"
                className="min-h-11"
                autoComplete="username"
                maxLength={64}
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={busy}
              />
              {invalid === "username" && (
                <p id="auth-error" role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {setup && (
                <FieldDescription>
                  Lowercase letters, numbers, dots, underscores or hyphens.
                </FieldDescription>
              )}
            </Field>
            <Field>
              <FieldLabel htmlFor="password">Password</FieldLabel>
              <Input
                aria-invalid={invalid === "password"}
                aria-describedby={invalid === "password" ? "auth-error" : undefined}
                id="password"
                type="password"
                className="min-h-11"
                autoComplete={setup ? "new-password" : "current-password"}
                required
                minLength={12}
                maxLength={256}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
              {invalid === "password" && (
                <p id="auth-error" role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              {setup && <FieldDescription>At least 12 characters.</FieldDescription>}
            </Field>
            {setup && (
              <Field>
                <FieldLabel htmlFor="confirm-password">Confirm password</FieldLabel>
                <Input
                  aria-invalid={invalid === "confirm-password"}
                  aria-describedby={invalid === "confirm-password" ? "auth-error" : undefined}
                  id="confirm-password"
                  type="password"
                  className="min-h-11"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  maxLength={256}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  disabled={busy}
                />
                {invalid === "confirm-password" && (
                  <p id="auth-error" role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
              </Field>
            )}
          </FieldGroup>
          {error && !invalid && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="w-full min-h-11" disabled={busy}>
            {busy ? "Please wait…" : setup ? "Create administrator" : "Sign in"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
