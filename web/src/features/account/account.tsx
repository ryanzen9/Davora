import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useSession } from "@/lib/api/session";
import { api, expectOk } from "@/lib/api/client";
import { CredentialPanel } from "./credentials";
import { originHeader, passwordValid, useAction } from "./shared";

export function AccountDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { session } = useSession();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>Personal account</DialogTitle>
          <DialogDescription>
            Manage WebDAV connections and password for {session.username}.
          </DialogDescription>
        </DialogHeader>
        {open && (
          <Tabs defaultValue="devices">
            <TabsList className="w-full">
              <TabsTrigger value="devices">WebDAV connections</TabsTrigger>
              <TabsTrigger value="password">Password</TabsTrigger>
            </TabsList>
            <TabsContent value="devices" className="pt-2">
              <CredentialPanel />
            </TabsContent>
            <TabsContent value="password" className="pt-2">
              <ChangePassword />
            </TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
function ChangePassword() {
  const { invalidateSession } = useSession();
  const action = useAction();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!passwordValid(next)) {
          action.setError("Use at least 12 characters and at most 256 UTF-8 bytes.");
          return;
        }
        if (next !== confirm) {
          action.setError("Passwords do not match.");
          return;
        }
        void action.run(async () => {
          expectOk(
            await api.PATCH("/auth/password", {
              params: { header: originHeader() },
              body: { currentPassword: current, newPassword: next },
            }),
          );
          setCurrent("");
          setNext("");
          setConfirm("");
          invalidateSession();
        }, "Password changed. Sign in again.");
      }}
    >
      <Field>
        <FieldLabel htmlFor="current-password">Current password</FieldLabel>
        <Input
          id="current-password"
          type="password"
          autoComplete="current-password"
          required
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="new-password">New password</FieldLabel>
        <Input
          id="new-password"
          type="password"
          autoComplete="new-password"
          required
          minLength={12}
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <FieldDescription>At least 12 characters, maximum 256 UTF-8 bytes.</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="confirm-password">Confirm password</FieldLabel>
        <Input
          id="confirm-password"
          type="password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          autoComplete="new-password"
        />
      </Field>
      {action.error && (
        <p role="alert" className="text-sm text-destructive">
          {action.error}
        </p>
      )}
      <Button type="submit" disabled={action.busy}>
        {action.busy ? "Changing…" : "Change password"}
      </Button>
      <p className="text-xs text-muted-foreground">
        Changing your password invalidates existing web sessions.
      </p>
    </form>
  );
}
