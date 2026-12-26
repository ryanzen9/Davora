import https from "node:https";
const secret = process.env.DAVORA_PROXY_SECRET;
const req = https.get(
  {
    hostname: "127.0.0.1",
    port: 8787,
    path: "/api/ready",
    // Only the container-local listener is probed. It may use a private CA.
    rejectUnauthorized: false,
    signal: AbortSignal.timeout(4000),
    headers: secret
      ? { "X-Davora-Proxy": secret, "X-Forwarded-For": "127.0.0.1", "X-Forwarded-Proto": "https" }
      : {},
  },
  (res) => {
    let text = "";
    res
      .setEncoding("utf8")
      .on("data", (chunk) => (text += chunk))
      .on("end", () => {
        process.exitCode = res.statusCode === 200 && text === "ready" ? 0 : 1;
      });
  },
);
req.on("error", () => {
  process.exitCode = 1;
});
