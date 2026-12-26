// Copied alongside the unmodified cf build. Only our TLS listener knows this per-boot secret.
import app from "./worker.js";

export default {
  fetch(request, env, ctx) {
    if (request.headers.get("X-Davora-Gateway") !== env.DAVORA_GATEWAY)
      return new Response("Forbidden", { status: 403 });
    const url = new URL(request.url);
    url.protocol = "https:";
    const secure = new Request(url, request);
    secure.headers.delete("X-Davora-Gateway");
    return app.fetch(secure, env, ctx);
  },
  scheduled: app.scheduled,
};
