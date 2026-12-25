import app from "./index.ts";
import type { Bindings } from "./auth/credentials.ts";

// The button publishes a public URL before the owner can visit it.
// Require the setup secret even if the dashboard omitted the binding.
export default {
  fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    return app.fetch(request, { ...env, requireSetupKey: true }, ctx);
  },
  scheduled: app.scheduled,
};
