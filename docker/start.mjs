import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
const env = process.env;
const data = env.DAVORA_DATA_DIR || "/data";
process.umask(0o077);
async function writable(dir) {
  await mkdir(dir, { recursive: true });
  await access(dir, constants.R_OK | constants.W_OK | constants.X_OK);
  await rm(await mkdtemp(dir + "/.check-"), { recursive: true });
}
async function configureTls() {
  const custom = env.DAVORA_CUSTOM_TLS;
  const dir = custom ? "/certs" : data + "/tls";
  if (!custom) {
    const staging = await mkdtemp(data + "/.tls-");
    try {
      await access(dir).catch(async (error) => {
        if (error.code !== "ENOENT") throw error;
        execFileSync("openssl", [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-days",
          "365",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
          "-addext",
          "basicConstraints=critical,CA:FALSE",
          "-keyout",
          staging + "/key.pem",
          "-out",
          staging + "/cert.pem",
        ]);
        await rename(staging, dir);
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  env.DAVORA_TLS_CERT = dir + "/cert.pem";
  env.DAVORA_TLS_KEY = dir + "/key.pem";
  await access(env.DAVORA_TLS_KEY, constants.R_OK);
  execFileSync(
    "openssl",
    ["x509", "-in", env.DAVORA_TLS_CERT, "-noout", "-checkend", "0", "-fingerprint", "-sha256"],
    { stdio: "inherit" },
  );
}
try {
  await writable(data);
  if (env.DAVORA_PROXY_SECRET && env.DAVORA_PROXY_SECRET.length < 32)
    throw Error("DAVORA_PROXY_SECRET must have at least 32 characters");
  await configureTls();
  if (process.argv[2] === "standalone") {
    await writable(data + "/database");
    await writable(data + "/files");
    env.DAVORA_DB_PATH = data + "/database/davora.sqlite";
    env.DAVORA_FILES_DIR = data + "/files";
    await import("../src/standalone/cli.ts");
  } else if (process.argv[2] === "workerd") {
    await writable(data + "/workerd");
    env.DAVORA_WORKERD_DATA = data + "/workerd";
    await import("../scripts/workerd/start.mjs");
  } else throw Error("Unknown runtime");
} catch (error) {
  console.error(error);
  console.error(
    "Startup failed. Check data directory permissions (container UID 1000) and certificates. For migration failures stop the service, restore the pre-upgrade volume and previous image. See docs/compose.md.",
  );
  process.exitCode = 1;
}
