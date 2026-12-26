import { once } from "node:events";

// The HTTPS test starts a detached process group. Kill its descendants too
// if the supervisor itself hangs before it can forward the signal.
export async function terminate(child, graceMs, { group = false, signalGroup = false } = {}) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (signalGroup && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
  else child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (group && process.platform !== "win32") {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    } else child.kill("SIGKILL");
  }, graceMs);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
