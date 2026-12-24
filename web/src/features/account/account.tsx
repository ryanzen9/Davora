import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useMock } from "@/lib/api/mock-context";
import { formatDate } from "@/lib/api/mock";
import { Laptop, Unlink } from "lucide-react";
import { toast } from "sonner";
export function AccountDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const { state, session, update } = useMock();
  const creds = state.credentials.credentials.filter((c) => c.userId === session.id);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>WebDAV connections</DialogTitle>
          <DialogDescription>
            Example device credentials for {session.username}. This prototype does not connect to a
            server.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {creds.length === 0 && (
            <p className="text-sm text-muted-foreground">No device credentials.</p>
          )}
          {creds.map((c) => (
            <div key={c.id} className="flex items-center gap-3">
              <Laptop className="size-5 text-muted-foreground" />
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm truncate">{c.label}</p>
                <p className="text-xs text-muted-foreground">
                  {c.scope} · {c.permission} · {formatDate(c.createdAt)}
                </p>
              </div>
              <Badge variant="secondary">{c.active ? "Active" : "Revoked"}</Badge>
              {c.active === 1 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Revoke ${c.label}`}
                  onClick={() => {
                    update({
                      ...state,
                      credentials: {
                        ...state.credentials,
                        credentials: state.credentials.credentials.map((x) =>
                          x.id === c.id
                            ? { ...x, active: 0, revokedAt: new Date().toISOString() }
                            : x,
                        ),
                      },
                    });
                    toast.success("Mock credential revoked");
                  }}
                >
                  <Unlink />
                </Button>
              )}
            </div>
          ))}
        </div>
        <Separator />
        <p className="text-xs text-muted-foreground">
          Credential creation and real connection instructions will be wired to the management API
          in a later iteration.
        </p>
      </DialogContent>
    </Dialog>
  );
}
