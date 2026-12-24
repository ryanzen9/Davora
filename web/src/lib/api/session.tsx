import { createContext, useContext, type ReactNode } from "react";
import type { SessionUser } from "./types";
export interface SessionContextValue {
  session: SessionUser;
  logout: () => Promise<void>;
  invalidateSession: () => void;
}
const context = createContext<SessionContextValue | null>(null);
export function SessionProvider({
  value,
  children,
}: {
  value: SessionContextValue;
  children: ReactNode;
}) {
  return <context.Provider value={value}>{children}</context.Provider>;
}
export function useSession() {
  const value = useContext(context);
  if (!value) throw new Error("No active session");
  return value;
}
