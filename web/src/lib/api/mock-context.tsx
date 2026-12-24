import { createContext, useContext, useState, type ReactNode } from "react";
import { createMockState, sessions, type MockState, type SessionUser } from "./mock";

const MockContext = createContext<{
  state: MockState;
  revision: number;
  session: SessionUser;
  setRole: (role: SessionUser["role"]) => void;
  update: (next: MockState) => void;
  reset: () => void;
} | null>(null);
export function MockProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState(createMockState);
  const [revision, setRevision] = useState(0);
  const [role, setRole] = useState<SessionUser["role"]>("admin");
  function update(next: MockState) {
    setState(next);
    setRevision((v) => v + 1);
  }
  return (
    <MockContext.Provider
      value={{
        state,
        revision,
        session: sessions[role],
        setRole,
        update,
        reset: () => update(createMockState()),
      }}
    >
      {children}
    </MockContext.Provider>
  );
}
export function useMock() {
  const ctx = useContext(MockContext);
  if (!ctx) throw new Error("Missing MockProvider");
  return ctx;
}
